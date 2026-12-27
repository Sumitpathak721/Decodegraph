import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createApp } from "../server/index.js";
import { openProject } from "../server/project.js";
import { compareSnapshot, markChanges } from "../src/changes.js";
import type { Files, Language, Snapshot } from "../shared.js";

async function fixture(t: TestContext, files: ReadonlyMap<string, string | Buffer>) {
  const root = await fs.mkdtemp(join(tmpdir(), "decodegraph-repo-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, text] of files) {
    const path = join(root, file);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, text);
  }
  const entries = async () => (await fs.readdir(root, { recursive: true })).sort();
  const before = await entries();
  return { root, checkClean: async () => assert.deepEqual(await entries(), before) };
}

async function scanUnchanged(t: TestContext, files: Map<string, Buffer>) {
  const { root, checkClean } = await fixture(t, files);
  const project = await openProject(root);
  const snapshot = await project();
  for (const [file, bytes] of files) assert.deepEqual(await fs.readFile(join(root, file)), bytes, file);
  await checkClean();
  return snapshot;
}

test("C++ insertion before replacements marks lines and their owning class and module", async t => {
  const src = (lines: string[]) => [
    "namespace Dialog { class Panel { void show() {", ...Array<string>(849).fill(""),
    ...lines, "refresh();", "} }; }", "namespace Other { void noop() {} }",
  ].join("\r\n");
  const { root, checkClean } = await fixture(t, new Map([["panel.cpp", src([
    "static const Ns::Size2 s_defaultDlgSize(300, 460);",
    "static const Ns::Size2 s_minimalDlgSize(300, 300);",
  ])]]));
  const project = await openProject(root);
  const before = await project();
  await fs.writeFile(join(root, "panel.cpp"), src([
    "int width = 300, height = 465;",
    "static const Ns::Size2 s_defaultDlgSize(width, height);",
    "static const Ns::Size2 s_minimalDlgSize(width, width);",
  ]));
  const after = await project();
  assert.equal(after.sourceChanges?.base, before.revision);
  const flows = markChanges(before.flows, after.flows, after.sourceChanges);
  const logic = flows.find(f => f.kind === "logic" && f.name.includes("show"))!;
  assert.deepEqual(logic.steps.filter(s => s.change).map(s => [s.source.line, s.change]),
    [[851, "added"], [852, "modified"], [853, "modified"]]);
  const parent = (id: string) => flows.find(f => f.steps.some(s => s.opens === id) && f.kind !== "journey")!;
  let child = logic;
  for (const type of ["class", "component"]) {
    const owner = parent(child.id);
    assert.ok(owner.id.startsWith(type), owner.id);
    assert.equal(owner.steps.find(s => s.opens === child.id)?.change, "modified");
    child = owner;
  }
  assert.equal(child.steps.filter(s => s.change).length, 1);
  assert.ok(parent(child.id).steps.every(s => !s.change));
  const reload = compareSnapshot(undefined, await project());
  assert.deepEqual(reload.flows, flows);
  if (process.geteuid) {
    const reopened = await openProject(root);
    assert.deepEqual(compareSnapshot(undefined, await reopened()).flows, flows);
  }
  await fs.writeFile(join(root, "panel.cpp"), src([]));
  const removed = await project();
  const remaining = markChanges(after.flows, removed.flows, removed.sourceChanges);
  assert.equal(remaining.find(f => f.id === child.id)?.steps.filter(s => s.change).length, 1);
  assert.ok(remaining.find(f => f.kind === "architecture")?.steps.every(s => !s.change));
  assert.ok(remaining.find(f => f.id === logic.id)?.steps.every(s => !s.change));
  await checkClean();
});

test("a section edit marks the owning method, not CMake, project or dependency diagrams", async t => {
  const files: Files = new Map([
    ["CMakeLists.txt", "add_subdirectory(engine)"],
    ["engine/CMakeLists.txt", "add_library(Engine panel.cpp)"],
    ["engine/panel.cpp", "int Panel::size() {\n  setup();\n  return 10;\n}"],
  ]);
  for (let i = 0; i < 498; i++) files.set(`data/empty${i}.ts`, "");
  const { root } = await fixture(t, files);
  const project = await openProject(root);
  await project();
  await fs.writeFile(join(root, "engine/panel.cpp"), files.get("engine/panel.cpp")!.replace("10", "20"));
  const current = compareSnapshot(undefined, await project());
  assert.equal(current.sourceChanges?.methods?.[0][0], "engine/panel.cpp");
  const build = current.flows.find(f => f.id === "build:overview")!;
  const top = current.flows.find(f => f.id === "projects:overview")!;
  assert.ok([...build.steps, ...top.steps].every(s => !s.change));
  const section = current.sections!.find(s => s.name.includes("engine"))!.id;
  const detail = compareSnapshot(undefined, await project(current.revision, undefined, section));
  assert.ok(detail.flows.find(f => f.kind === "architecture")?.steps.every(s => !s.change));
  assert.ok(detail.flows.some(f => f.kind === "logic" && f.steps.some(s => s.source.line === 3 && s.change === "modified")));
});

test("a changed inline IPC handler marks its own trace, not the sibling channel", async t => {
  const handlers = `function register() {
    ipcMain.handle("save", () => {
      return 1;
    });
    ipcMain.handle("load", () => {
      return 2;
    });
  }`;
  const { root } = await fixture(t, new Map([
    ["server.mts", handlers],
    ["client.cjs", `ipcRenderer.invoke("save");\nipcRenderer.invoke("load");`],
  ]));
  const project = await openProject(root);
  await project();
  await fs.writeFile(join(root, "server.mts"), handlers.replace("return 1", "return 3"));
  const view = compareSnapshot(undefined, await project());
  const trace = view.flows.find(f => f.id.startsWith("ipc:channels:"))!;
  assert.equal(trace.steps.length, 4);
  assert.deepEqual(trace.steps.filter(s => s.change).map(s => s.label.split(" · ").at(-1)), ["save", "save"]);
});

test("large XML collections keep original section sizes, drilldown and edit spans", async t => {
  const doc = `<Page>${" ".repeat(480 * 1024)}\n<Text/>\n</Page>`;
  const files: Files = new Map();
  for (let i = 0; i < 10; i++) files.set(`ui/${i}.xaml`, doc);
  const { root } = await fixture(t, files);
  const project = await openProject(root);
  const before = await project();
  assert.equal(before.sections?.length, 10);
  const section = before.sections![0].id;
  const first = before.flows.flatMap(f => f.steps).find(s => s.section === section)!;
  assert.equal(first.source.end, doc.length);
  await fs.writeFile(join(root, "ui/0.xaml"), doc.replace("Text", "Button"));
  const after = await project();
  const detail = compareSnapshot(undefined, await project(after.revision, undefined, section));
  const xml = detail.flows.find(f => f.kind === "logic" && f.scope?.language === "xml")!;
  assert.deepEqual(xml.steps.map(s => [s.label, s.change]), [["<Page>", "modified"], ["<Button>", "modified"]]);
});

test("an XML text-only edit marks enclosing elements without exposing text", async t => {
  const original = "<Page>\n<Title>\nOriginal\n</Title>\n<Icon/>\n</Page>";
  const { root } = await fixture(t, new Map([["Page.xaml", original]]));
  const project = await openProject(root);
  await project();
  await fs.writeFile(join(root, "Page.xaml"), original.replace("Original", "ChangedText"));
  const current = compareSnapshot(undefined, await project());
  const xml = current.flows.find(f => f.kind === "logic")!;
  assert.deepEqual(xml.steps.map(s => s.change), ["modified", "modified", undefined]);
  assert.ok(current.flows.find(f => f.kind === "architecture")?.steps.every(s => !s.change));
  assert.doesNotMatch(JSON.stringify(current), /ChangedText/);
});

test("BOM-marked XAML and project XML are parsed without running project code", async t => {
  const result = await scanUnchanged(t, new Map([
    ["Window.xaml", Buffer.from("\uFEFF<Window><Grid/></Window>", "utf16le")],
    ["App.vcxproj", Buffer.from("\uFEFF<Project/>", "utf16le")],
  ]));
  assert.ok(result.flows.some(f => f.steps.some(s => s.label === "<Grid>")));
  assert.ok(result.flows.some(f => f.steps.some(s => s.label === "App.vcxproj")));
});

test("scans unmarked ASCII UTF-16LE CMD and BOM-marked PowerShell but skips binary input", async t => {
  const { fileCount, flows, diagnostics, fields } = await scanUnchanged(t, new Map([
    ["run.cmd", Buffer.from("@echo off\r\nexit /b 0\r\n", "utf16le")],
    ["run.ps1", Buffer.from("\uFEFF# café\r\nfunction Run-App { return 2 }\r\n", "utf16le")],
    ["binary.cmd", Buffer.from([0x41, 0, 0x02, 0, 0x42, 0])],
  ]));
  assert.equal(fileCount, 2);
  assert.deepEqual(fields, []);
  assert.ok(diagnostics.some(note => note.startsWith("binary.cmd: skipped")));
  for (const language of ["cmd", "powershell"]) {
    assert.ok(flows.some(f => f.kind === "logic" && f.scope?.language === language
      && f.steps.some(s => s.kind === "result")), language);
  }
});

test("Go main packages in different directories have distinct components and labels", async t => {
  const main = Buffer.from("package main\nfunc main() { println(1) }\n");
  const files = new Map([["client/main.go", main], ["server/main.go", main]]);
  const { flows } = await scanUnchanged(t, files);
  const diagram = flows.find(f => f.kind === "architecture");
  assert.ok(diagram);
  assert.equal(diagram.steps.length, 2);
  assert.deepEqual(new Set(diagram.steps.map(s => s.source.file)), new Set(files.keys()));
  const [first, second] = diagram.steps;
  assert.notEqual(first.label, second.label);
  assert.notEqual(first.opens, second.opens);
  for (const step of diagram.steps) {
    assert.ok(flows.some(f => f.kind === "component" && f.id === step.opens && f.scope?.module === "main"));
  }
});

const cmake: Files = new Map([
  ["native/CMakeLists.txt", "project(App)\ninclude(Build/tools.cmake)"],
  ["native/Build/tools.cmake", "add_custom_target(Tools)"],
]);

test("repository overview prioritizes distinct user choices without adding section diagrams", async t => {
  const files: Files = new Map([
    ["native/Panel.cpp", `
      Panel::Panel() { connect(box, &QLineEdit::textEdited, this, &Panel::check); }
      void Panel::check(const QString& name) {
        if (name.isEmpty()) box->setToolTip(tr("Enter a name."));
        else box->setToolTip("");
      }`],
    ["web/Panel.tsx", `import { show } from "./message.js";
      const panel = <button onClick={show}>View receipt</button>;`],
    ["web/message.ts", `export function show() { alert("Payment received."); }`],
    ["web/index.html", `<form><button>Continue</button></form>`.repeat(2)],
  ]);
  const padding = "#".padEnd(512 * 1024);
  for (let i = 0; i < 8; i++) files.set(`lib/${i}.py`, padding);
  const { root, checkClean } = await fixture(t, files);
  const project = await openProject(root);
  const { experiences, revision, sections, flows, fields } = await project();
  assert.ok(experiences);
  assert.deepEqual(experiences.map(item => item.title), ["Edit the name", "View receipt", "Continue"]);
  assert.equal(experiences[0].paths.length, 2);
  assert.equal(experiences[1].paths[0].result, "Payment received.");
  assert.ok(!flows.some(flow => flow.kind === "logic" || flow.kind === "journey"));
  assert.deepEqual(fields, []);
  assert.deepEqual((await project(revision)).experiences, experiences);
  const web = sections?.find(section => section.name === "web");
  assert.ok(web);
  const detail = await project(revision, undefined, web.id);
  assert.equal(detail.experiences?.[0].title, "View receipt");
  assert.ok(detail.flows.some(flow => flow.kind === "logic"));
  assert.deepEqual(detail.fields, []);
  await checkClean();
});

test("over 4 MiB: overview links IPC endpoints to read-only sections and rejects stale reads", async t => {
  const files = new Map(cmake);
  const padding = "//".padEnd(512 * 1024);
  for (let i = 0; i < 8; i++) files.set(`lib/${i}.ts`, padding);
  files.set("web/Retry.jsx", `const view = <button onClick={() => alert("Try again.")}>Retry</button>;`);
  files.set("native/Bridge.cs", 'class Bridge { void Init() { ipc.Handle("save", Save); } }');
  files.set("ui/save.ts", 'export function save(n: number) { if (n >= 2) return ipcRenderer.invoke("save"); return 0; }');
  const { root, checkClean } = await fixture(t, files);
  const app = await createApp(root, fetch, { watch: true });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { "X-DecodeGraph": "1", Origin: origin, "Content-Type": "application/json" };
  const response = await fetch(`${origin}/api/project`, { headers });
  assert.equal(response.status, 200);
  const overview = await response.json() as Snapshot;
  const { revision, flows, sections } = overview;
  assert.equal(overview.watch, true);
  assert.equal(overview.section, "");
  assert.equal(overview.fileCount, files.size);
  assert.deepEqual(overview.fields, []);
  assert.equal(overview.experiences?.[0].paths[0].result, "Try again.");
  assert.ok(sections && sections.reduce((sum, s) => sum + s.count, 0) === files.size);
  const build = flows.find(f => f.id === "build:overview");
  const tools = build?.steps.find(s => s.source.file === "native/Build/tools.cmake" && s.kind === "entry");
  assert.ok(build?.edges.some(edge => edge.to === tools?.id && edge.label?.includes("include")));
  const ipc = flows.find(f => f.id.startsWith("ipc:"));
  assert.ok(ipc);
  const [sender, receiver] = ipc.steps;
  assert.equal(sender.source.file, "ui/save.ts");
  assert.equal(receiver.source.file, "native/Bridge.cs");
  const section = sender.section;
  assert.ok(section && sections.some(s => s.id === section));
  assert.ok(receiver.section && receiver.section !== section);
  assert.ok(flows.find(f => f.id === "directory:overview")?.steps.some(s => s.section === section));

  const readSection = (id: string) => fetch(`${origin}/api/section`, {
    method: "POST", headers, body: JSON.stringify({ revision, section: id }),
  });
  const result = await readSection(section);
  assert.equal(result.status, 200);
  const detail = await result.json() as Snapshot;
  assert.equal(detail.revision, revision);
  assert.equal(detail.section, section);
  assert.equal(detail.watch, true);
  assert.ok(detail.flows.some(f => f.kind === "logic" && f.scope?.language === "typescript"
    && f.steps.some(s => s.kind === "decision")));
  assert.deepEqual(detail.fields, []);
  for (const flow of detail.flows) {
    assert.ok(flow.steps.every(s => s.source.file === "ui/save.ts" && !s.fields.length && !s.callEdit && !s.insertCall));
    assert.ok(flow.edges.every(e => !e.field));
  }
  const project = await openProject(root);
  await assert.rejects(project(revision, []), { status: 422 });
  assert.equal((await readSection("missing")).status, 404);
  await fs.appendFile(join(root, "native/Build/tools.cmake"), "\n# changed");
  assert.equal((await readSection(section)).status, 409);
  await checkClean();
});

test("small mixed repositories route read-only languages and still sync JS and TS", async t => {
  const sources: [string, Language, string][] = [
    ["App.csproj", "dotnet", '<Project Sdk="Microsoft.NET.Sdk" />'],
    ["App.cs", "csharp", "class App { int Run() { return 2; } }"],
    ["app.rb", "ruby", "def run\n  return 2\nend"],
    ["app.php", "php", "<?php function run() { return 2; }"],
    ["app.go", "go", "package app\nfunc run() int { return 2 }\n"],
    ["app.sh", "bash", "run() { return 2; }\n"],
    ["app.cmd", "cmd", "exit /b 2"],
    ["app.ps1", "powershell", "function Run-App { return 2 }"],
    ["index.html", "html", '<link rel="stylesheet" href="app.css"><main>Hi</main>'],
    ["app.css", "css", "main { padding: 2px }"],
    ["first.js", "javascript", "export function first() { return 2; }"],
    ["second.ts", "typescript", "export function second(): number { return 2; }"],
  ];
  for (const [file, text] of cmake) sources.push([file, "cmake", text]);
  const files = new Map(sources.map(([file, , text]) => [file, text]));
  const { root, checkClean } = await fixture(t, files);
  const project = await openProject(root);
  const { fileCount, flows, fields, revision } = await project();
  assert.equal(fileCount, files.size);
  for (const [file, language] of sources) {
    assert.ok(flows.some(f => f.kind === "logic" && f.scope?.language === language
      && f.steps.some(s => s.source.file === file)), file);
  }
  const editable = ["first.js", "second.ts"];
  assert.deepEqual(new Set(fields.map(f => f.file)), new Set(editable));
  const edits = editable.map(file => {
    const field = fields.find(f => f.file === file && f.kind === "number");
    assert.ok(field);
    return { id: field.id, value: "3" };
  });
  const synced = await project(revision, edits);
  assert.notEqual(synced.revision, revision);
  for (const [file, text] of files) {
    assert.equal(await fs.readFile(join(root, file), "utf8"), editable.includes(file) ? text.replace("2", "3") : text);
  }
  await checkClean();
});
