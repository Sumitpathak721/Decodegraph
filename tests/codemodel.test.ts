import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { readCodemodel } from "../server/codemodel.js";
import { openProject } from "../server/project.js";
import { semanticDocument } from "../server/semantics.js";
import { sourceTarget } from "../shared.js";

async function fixture(t: TestContext) {
  const temp = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "decodegraph-cmake-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = join(temp, "source"), build = join(temp, "build");
  const reply = join(build, ".cmake/api/v1/reply");
  await fs.mkdir(root);
  await fs.mkdir(reply, { recursive: true });
  const write = (name: string, data: unknown) => fs.writeFile(join(reply, name), JSON.stringify(data));
  const model = { kind: "codemodel", version: { major: 2, minor: 6 }, jsonFile: "codemodel-v2-abcd.json" };
  const app = { name: "Viewer", id: "Viewer::@123", jsonFile: "target-Viewer-abcd.json" };
  const lib = { name: "Core", id: "Core::@456", jsonFile: "target-Core-abcd.json" };
  const paths = { source: root.replaceAll(sep, "/"), build: build.replaceAll(sep, "/") };
  const config = { name: "Debug", targets: [app, lib] };
  const data = { kind: model.kind, version: model.version, paths, configurations: [config] };
  await write("index-2026-12.json", { objects: [model] });
  await write(model.jsonFile, data);
  await write(app.jsonFile, { name: app.name, id: app.id, dependencies: [{ id: lib.id }] });
  await write(lib.jsonFile, { name: lib.name, id: lib.id, artifacts: [{ path: "out/libCore.a" }] });
  return { root, temp, build, reply, write, model, data, config, app, lib, read: () => readCodemodel(root, build) };
}

test("configured membership overrides declarations and joins indexed sources to methods", async t => {
  const { root, build, write, app, lib, model, data, config } = await fixture(t);
  await fs.writeFile(join(root, "CMakeLists.txt"), `add_library(Core stale.cpp)
target_sources(Core PRIVATE price.cpp)
add_executable(Viewer main.cpp)
add_library(Inactive stale.cpp)`);
  await fs.writeFile(join(root, "price.cpp"), "struct Product { int price() { return 5; } };");
  await fs.writeFile(join(root, "stale.cpp"), "int stale() { return 1; }");
  await fs.writeFile(join(root, "main.cpp"), "int main() { return 0; }");
  await fs.mkdir(join(root, "child"));
  await fs.writeFile(join(root, "child/CMakeLists.txt"), "target_sources(Core PRIVATE helper.cpp)");
  await fs.writeFile(join(root, "child/helper.cpp"), "int help(){ return 0; }");
  const project = await openProject(root, build);
  await write(model.jsonFile, { ...data, configurations: [config, { ...config, name: "Release" }] });
  await write(app.jsonFile, { ...app, sources: [], dependencies: [{ id: lib.id }] });
  const core = { ...lib, type: "STATIC_LIBRARY", sources: [
    { path: `${data.paths.source}/price.cpp`, compileGroupIndex: 0 },
    { path: "main.cpp", isGenerated: true }, { path: "../stale.cpp" }, { path: "/outside/private.cpp", isGenerated: true },
  ], compileGroups: [{ language: "CXX", sourceIndexes: [0, 1],
    defines: [{ define: "STORE=hidden" }, { define: "SECRET_KEY=hidden" }],
    includes: [{ path: `${data.paths.source}/include` }, { path: "/private/sdk" }, { path: "../outside" }] }] };
  await write(lib.jsonFile, core);
  const snapshot = await project();
  const doc = semanticDocument(snapshot);
  const targets = doc.modules.filter(m => m.kind === "target");
  assert.equal(targets.length, 4);
  assert.equal(new Set(targets.map(m => m.id)).size, 4);
  assert.doesNotMatch(JSON.stringify(targets), /hidden|private|SECRET|::@|outside/);
  const id = (path: string) => doc.sourceUnits.find(u => u.path === path)!.id;
  for (const target of targets) {
    const b = target.build;
    assert.ok(b?.origin === "configured");
    const flow = snapshot.flows.find(f => f.id === b.flowId)!;
    const step = flow.steps.find(s => s.id === b.stepId)!;
    assert.equal(step.label, target.name);
    if (target.name === "Viewer") {
      assert.deepEqual(target.sourceUnitIds, []);
      const dep = targets.find(m => m.id === b.dependencyIds[0])!;
      assert.equal(dep.name, "Core");
      assert.ok(dep.build?.origin === "configured" && dep.build.configuration === b.configuration);
      continue;
    }
    assert.equal(b.targetType, "STATIC_LIBRARY");
    assert.deepEqual(target.sourceUnitIds, [id("price.cpp"), id("main.cpp")]);
    assert.deepEqual(b.generatedSourceUnitIds, [id("main.cpp")]);
    assert.equal(b.generatedCount, 2);
    assert.equal(b.unindexedCount, 2);
    assert.deepEqual(b.compileGroups, [{ language: "CXX", sourceUnitIds: target.sourceUnitIds, defines: ["STORE"], includes: ["include"] }]);
    const file = snapshot.flows.find(f => f.id === step.opens)!.steps.find(s => s.label === "price.cpp")!;
    assert.ok(snapshot.flows.some(f => f.id === file.opens && f.kind === "component"));
  }
  const method = doc.symbols.find(s => s.name === "price" && s.kind === "method")!;
  assert.equal(method.occurrences[0].source.sourceUnitId, id("price.cpp"));
  const focus = semanticDocument(snapshot, snapshot.flows.find(f => f.id === method.bodyWorkflowId)!);
  const buildInfo = focus.modules.find(m => m.kind === "target")!.build;
  assert.ok(buildInfo?.origin === "configured");
  assert.deepEqual(buildInfo.generatedSourceUnitIds, []);
  assert.deepEqual(buildInfo.compileGroups[0].sourceUnitIds, [id("price.cpp")]);
  await write(lib.jsonFile, { ...core, compileGroups: [{ language: "CXX", sourceIndexes: [99] }] });
  const fallback = await project();
  assert.match(fallback.diagnostics.join(" "), /compile group/i);
  const [declared, duplicate] = fallback.semantic!.modules.filter(m => m.name === "Core");
  assert.equal(duplicate, undefined);
  assert.equal(declared.build?.origin, "declared");
  assert.deepEqual(declared.sourceUnitIds, [id("CMakeLists.txt"), id("stale.cpp"), id("price.cpp"), id("child/helper.cpp")]);
});

test("section cache applies the latest build membership without leaking other section files", async t => {
  const { root, build, write, lib } = await fixture(t);
  for (let i = 0; i <= 500; i++) await fs.writeFile(join(root, `unit${i}.cpp`), `int f${i}(){ return ${i}; }`);
  const project = await openProject(root, build);
  const source = (i: number) => ({ path: `unit${i}.cpp`, compileGroupIndex: 0 });
  const update = (i: number) => write(lib.jsonFile, { ...lib, sources: [source(i), source(99)], compileGroups: [{ language: "CXX" }] });
  await update(0);
  const first = await project();
  const section = first.flows.flatMap(f => f.steps).find(s => s.label === "unit0.cpp" && s.id.startsWith("cmake-api:"))!.section;
  assert.ok(section);
  const local = await project(first.revision, undefined, section);
  assert.equal(sourceTarget(local.flows, { file: "unit0.cpp" })?.flow.id, "component:unit0.cpp");
  const target = local.semantic!.modules.find(m => m.name === "Core")!;
  assert.deepEqual(target.sourceUnitIds, [local.semantic!.sourceUnits.find(u => u.path === "unit0.cpp")!.id]);
  assert.ok(target.build?.origin === "configured");
  assert.deepEqual(target.build.compileGroups[0].sourceUnitIds, target.sourceUnitIds);
  await update(98);
  await assert.rejects(project(first.revision, undefined, section), { status: 409 });
  const next = await project(undefined, undefined, section);
  assert.ok(!next.semantic!.modules.some(m => m.name === "Core"));
});

test("real CMake File API maps globbed sources and target dependencies", { skip: process.env.DECODEGRAPH_TEST_CMAKE !== "1" }, async t => {
  const { root, build, reply } = await fixture(t);
  await fs.rm(reply, { recursive: true });
  const query = join(build, ".cmake/api/v1/query");
  await fs.mkdir(query, { recursive: true });
  await fs.writeFile(join(query, "codemodel-v2"), "");
  await fs.writeFile(join(root, "CMakeLists.txt"), `cmake_minimum_required(VERSION 3.20)
project(Store LANGUAGES CXX)
file(GLOB inputs "Price*.cpp")
add_library(Pricing STATIC \${inputs})
target_compile_definitions(Pricing PRIVATE RATE=42)
target_include_directories(Pricing PRIVATE include)
add_executable(StoreApp main.cpp)
target_link_libraries(StoreApp PRIVATE Pricing)`);
  await fs.writeFile(join(root, "Price.cpp"), "int price() {return 42;}");
  await fs.writeFile(join(root, "main.cpp"), "int main() {return 0;}");
  // Only this fixed, disposable test project is configured. No shell or user paths.
  await promisify(execFile)("cmake", ["-S", root, "-B", build], { timeout: 30000 });
  const snapshot = await (await openProject(root, build))();
  const doc = semanticDocument(snapshot);
  const lib = doc.modules.find(m => m.name === "Pricing")!;
  const app = doc.modules.find(m => m.name === "StoreApp")!;
  assert.ok(lib.build?.origin === "configured", snapshot.diagnostics.join(" "));
  assert.ok(app.build?.origin === "configured" && app.build.dependencyIds.includes(lib.id));
  assert.equal(lib.build.projectName, "Store");
  assert.ok(lib.build.compileGroups[0].defines.includes("RATE"));
  assert.ok(lib.build.compileGroups[0].includes.includes("include"));
  const method = doc.symbols.find(s => s.name === "price")!;
  assert.ok(lib.sourceUnitIds.includes(method.occurrences[0].source.sourceUnitId));
  assert.ok(doc.workflows.some(w => w.ownerSymbolId === method.id));
});

test("uses the latest File API index and separates configured edges, libraries and on-disk artifacts", async t => {
  const { build, write, app, read, data, model, config } = await fixture(t);
  await write("index-2026-01.json", { objects: [] });
  await write(model.jsonFile, { ...data, configurations: [config, { ...config, name: "Release" }] });
  await write(app.jsonFile, {
    ...app, dependencies: [{ id: "Core::@456" }],
    link: { commandFragments: [
      { role: "libraries", fragment: '"/private/sdk dir/libCodec.so.1"' },
      { role: "libraries", fragment: "-lz" },
      { role: "libraries", fragment: "C:\\private\\SDK\\Renderer.lib" },
      { role: "libraries", fragment: "-Wl,-rpath,/private/hidden.a" },
      { role: "libraries", fragment: "https://hidden@example.org/download.a" },
      { role: "flags", fragment: "/private/hidden.a" },
    ] },
  });
  assert.doesNotMatch(JSON.stringify(await read()), /present/i);
  await fs.mkdir(join(build, "out"));
  await fs.writeFile(join(build, "out/libCore.a"), "not a real binary");
  const { flows, diagnostics } = await read();
  assert.deepEqual(diagnostics, []);
  assert.equal(flows.length, 2);
  assert.match(flows[0].name, /Debug/);
  assert.match(flows[1].name, /Release/);
  assert.doesNotMatch(JSON.stringify(flows), /private|hidden|download|rpath|not a real binary|::@/);
  const ids = new Set<string>();
  for (const flow of flows) {
    assert.match(flow.name, /configured/i);
    for (const { id } of [flow, ...flow.steps, ...flow.edges]) {
      assert.ok(id.startsWith("cmake-api:") && !ids.has(id));
      ids.add(id);
    }
    const labels = new Map(flow.steps.map(step => [step.id, step.label]));
    for (const step of flow.steps) {
      assert.deepEqual(step.fields, []);
      assert.match(step.source.file, /^\.cmake\/api\/v1\/reply\/[^/]+\.json$/);
    }
    const edges = flow.edges.map(edge => `${labels.get(edge.from)} ${edge.label} ${labels.get(edge.to)}`).join("\n");
    assert.match(edges, /Viewer configured dependency Core/);
    for (const library of ["libCodec.so.1", "z", "Renderer.lib"]) {
      assert.ok(edges.includes(`Viewer configured link ${library}`));
    }
    assert.match(edges, /Core .*present.* libCore\.a/);
  }
});

test("accepts client-specific and direct CMake replies without mixing target identities", async t => {
  const { write, model, read, app, lib } = await fixture(t);
  await write("index-2026-12.json", { objects: [model], reply: { "client-ide": {} } });
  assert.equal((await read()).flows.length, 1);
  await write("index-2026-12.json", { reply: { "codemodel-v2": model } });
  assert.equal((await read()).flows.length, 1);
  await write(app.jsonFile, { ...app, id: lib.id });
  const stale = await read();
  assert.deepEqual(stale.flows, []);
  assert.match(stale.diagnostics.join(""), /mismatch/i);
});

test("rejects missing replies, wrong sources, unsupported versions and relative or remote roots", async t => {
  const { root, build, write, model, data, read } = await fixture(t);
  for (const dir of ["build", "//host/share", join(build, "absent")]) {
    const result = await readCodemodel(root, dir);
    assert.deepEqual(result.flows, []);
    assert.ok(result.diagnostics.length);
  }
  await write(model.jsonFile, { ...data, paths: { source: "/wrong/private" } });
  const wrong = await read();
  assert.deepEqual(wrong.flows, []);
  assert.match(wrong.diagnostics.join(""), /source/i);
  assert.doesNotMatch(JSON.stringify(wrong), /private/);
  await write("index-2026-12.json", { objects: [{ ...model, version: { major: 1 } }] });
  assert.match((await read()).diagnostics.join(""), /codemodel/i);
});

test("invalid metadata paths, malformed and excessive replies fail closed without echoing JSON", async t => {
  const { reply, write, model, data, app, config, read } = await fixture(t);
  for (const jsonFile of ["../target-hidden.json", "target-..\\hidden.json", join(reply, app.jsonFile)]) {
    await write(model.jsonFile, { ...data, configurations: [{ ...config, targets: [{ ...app, jsonFile }] }] });
    const result = await read();
    assert.deepEqual(result.flows, []);
    assert.ok(result.diagnostics.length);
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
  }
  await write(model.jsonFile, { ...data, configurations: [{ ...config, targets: Array(2500).fill(app) }] });
  assert.deepEqual((await read()).flows, []);
  await write(model.jsonFile, data);
  for (const contents of ['{"hidden":', '{"dependencies":{}}', " ".repeat(2 ** 21)]) {
    await fs.writeFile(join(reply, app.jsonFile), contents);
    const result = await read();
    assert.ok(result.diagnostics.length);
    assert.ok(!result.flows.some(flow => flow.steps.some(step => step.label === "Viewer")));
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
  }
});

test("does not follow directory or file symlinks or probe escaping artifacts", async t => {
  const { root, temp, build, reply, write, lib, read } = await fixture(t);
  const outside = join(root, "outside.a");
  await fs.writeFile(outside, "unused");
  await fs.symlink(root, join(build, "alias"), "dir");
  await fs.symlink(outside, join(build, "file.a"));
  await write(lib.jsonFile, { ...lib, artifacts: [outside, "../source/outside.a", "alias/outside.a", "file.a"]
    .map(path => ({ path })) });
  const result = await read();
  assert.ok(result.flows[0].steps.some(step => step.label === "Core"));
  assert.doesNotMatch(JSON.stringify(result), /present|outside\.a/);
  const moved = join(temp, "reply");
  await fs.rename(reply, moved);
  await fs.symlink(moved, reply, "dir");
  assert.deepEqual((await read()).flows, []);
  await fs.unlink(reply);
  await fs.rename(moved, reply);
  const index = join(reply, "index-2026-12.json");
  await fs.rename(index, join(temp, "index"));
  await fs.symlink(join(temp, "index"), index);
  assert.deepEqual((await read()).flows, []);
});
