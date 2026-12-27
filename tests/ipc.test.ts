import assert from "node:assert/strict";
import test from "node:test";
import type { Files, Flow } from "../shared.js";
import { ipcFlows } from "../server/ipc.js";

function check(files: Files, logic: Flow[] = []) {
  const flows = ipcFlows(files, [], logic);
  assert.deepEqual(flows, ipcFlows(new Map([...files].reverse()), [], logic));
  assert.equal(new Set(flows.map(f => f.id)).size, flows.length);
  for (const flow of flows) {
    assert.match(flow.id, /^ipc:/);
    const ids = new Set(flow.steps.map(s => s.id));
    assert.equal(ids.size, flow.steps.length);
    for (const edge of flow.edges) assert.ok(ids.has(edge.from) && ids.has(edge.to));
    for (const step of flow.steps) {
      assert.ok(flow.edges.some(e => e.from === step.id || e.to === step.id));
      if (step.opens) assert.ok(logic.some(f => f.id === step.opens));
      const { file, line, start, end } = step.source;
      const text = files.get(file)!;
      assert.ok(start >= 0 && start < end && end <= text.length);
      assert.equal(line, text.slice(0, start).split("\n").length);
    }
  }
  return flows;
}

test("literal IPC endpoints match across supported languages, with exact source and innermost logic", () => {
  const ts = `function ui() {\r\n  const run = () => ipcRenderer.invoke(\n    'doc:save', data);\n}`;
  const files: Files = new Map([
    ["ui.ts", ts], ["bridge.cs", `ipc.Handle("doc:save", save);`],
    ["ui.js", `ipcRenderer.send("changed", x)`], ["main.js", `ipcMain.on("changed", update)`],
    ["native.cpp", `rpc->call("preview", data);`], ["Server.java", `rpc.registerHandler("preview", handler);`],
    ["notify.py", `ipc.send('notify', x)`], ["service.py", `@ipc.on("notify")\ndef notify(x): pass`],
  ]);
  const logic: Flow[] = [0, ts.indexOf("()")].map((start, i) => ({
    id: `logic:${i}`, name: "fn", kind: "logic", edges: [],
    steps: [{ id: "fn", kind: "entry", fields: [], label: "fn", source: { file: "ui.ts", line: i + 1, start, end: ts.length - i } }],
  }));
  const flows = check(files, logic);
  const steps = flows.flatMap(f => f.steps);
  assert.deepEqual(new Set(steps.map(s => s.source.file)), new Set(files.keys()));
  const send = steps.find(s => s.source.file === "ui.ts")!;
  assert.equal(send.opens, "logic:1");
  assert.equal(send.source.start, ts.indexOf("ipcRenderer"));
  assert.match(JSON.stringify(flows), /inferred/i);
  assert.match(send.label, /^Call site/);
  assert.ok(steps.filter(s => s.kind === "result").every(s => s.label.startsWith("Listener site")));
  assert.doesNotMatch(JSON.stringify(flows), /verified/i);
});

test("webContents events are not reverse IPC listeners", () => {
  const files: Files = new Map([["main.js", `win.webContents.send("ready"); win.webContents.on("ready", f);`]]);
  assert.deepEqual(check(files), []);
  files.set("renderer.js", `ipcRenderer.on("ready", listener);`);
  const [flow] = check(files);
  assert.equal(flow.steps[1].source.file, "renderer.js");
  assert.equal(flow.steps[1].members, undefined);
});

test("Electron directions, cross-language registrations and distinct buses stay separate", () => {
  const flows = check(new Map([
    ["ui.ts", `ipcRenderer.on("tick", f); ipcRenderer.send("tick", 1); ipcRenderer.invoke("save", 1);`],
    ["main.js", `win.webContents.send("tick", 2); bus.on("save", f);`],
    ["handler.cs", `[IpcHandler("save")] void Save() {}`],
    ["Server.java", `ipc.subscribe("tick", handler);`],
  ]));
  const steps = flows.flatMap(f => f.steps);
  assert.equal(steps.length, 6);
  assert.doesNotMatch(JSON.stringify(steps), /bus\.on/);
  for (const { edges, steps } of flows) for (const edge of edges) {
    const from = steps.find(s => s.id === edge.from)!;
    const to = steps.find(s => s.id === edge.to)!;
    if (from.label.includes("webContents")) assert.match(to.label, /ipcRenderer\.on/);
    if (from.label.includes("ipcRenderer.send")) assert.match(to.label, /ipc\.subscribe/);
  }
});

test("comments, strings, dynamic channels and unrelated or incompatible APIs never establish routes", () => {
  const files: Files = new Map([
    ["main.ts", `ipcMain.handle("save", fn); ipcRenderer.send("save", x); // ipcRenderer.invoke("save")
      const s = \`ipc.send("save")\`; ipc.send("save" + suffix); ipc.send(channel); thing.send("save");`],
    ["service.py", `# ipc.send("save")\n'''ipc.send("save")'''\nipc.send("Save")`],
    ["other.cpp", `/* rpc.call("save"); */ const auto s = R"(ipc.send("save"))";`],
    ["client.cs", `var s = @"ipc.Send(""save"")";`],
    ["Api.java", `void save() {} /* ipc.send("save"); */`],
  ]);
  assert.deepEqual(check(files), []);
});

test("generated RPC uses CMake namespace, contract member, proxy call and derived-class definition", () => {
  const files: Files = new Map([
    ["src/CMakeLists.txt", `acad_json_rpc(DocRpc CPP_NAMESPACE Docs SOURCE \${CMAKE_CURRENT_SOURCE_DIR}/rpc/Doc.cs)`],
    ["src/rpc/Doc.cs", `using Autodesk.JsonRpcGen;
      public interface DocumentInterop {
        [Sync][ScriptFunctionFlags((int)Flags.RequiresDocument)] bool saveAs(int[] fileName, int version);
        int size { get; set; }
        // void missing();
        void close();
      }`],
    ["ui.cpp", `// Docs::DocumentInteropProxy::close(proxy);
      return SyncIpcCallHelper::call(
        &Docs::DocumentInteropProxy::saveAs, proxy, name, version);
      Docs::DocumentInteropProxy::get_size(proxy);
      Other::DocumentInteropProxy::close(proxy);
      Docs::DocumentInteropProxy::missing(proxy);
      auto label = "Docs::DocumentInteropProxy::close(proxy)";
      auto unused = &Docs::DocumentInteropProxy::close;`],
    ["stub.h", `class API Handler : public Docs::DocumentInterop, public Observer {};`],
    ["stub.cpp", `bool Handler::saveAs(JsonRpcProxy* proxy, Foo name, int version) { return true; }
      int Handler::get_size(JsonRpcProxy* proxy) { return 3; }
      void Handler::close(JsonRpcProxy* proxy) {}
      void Handler::missing(JsonRpcProxy* proxy) {}
      bool Unrelated::saveAs() { return false; }`],
  ]);
  const [flow] = check(files);
  assert.match(flow.name, /DocumentInterop/);
  const labels = flow.steps.map(s => s.label).join(" ");
  assert.match(labels, /saveAs/);
  assert.match(labels, /get_size/);
  assert.match(labels, /Implementation site/);
  assert.doesNotMatch(labels, /close|missing|Unrelated|Verified/);
  for (const file of ["ui.cpp", "src/rpc/Doc.cs", "stub.cpp"]) {
    assert.equal(flow.steps.filter(s => s.source.file === file).length, 2);
  }
  assert.match(JSON.stringify(flow.edges), /inferred/i);
  files.delete("stub.h");
  assert.deepEqual(check(files), []);
});

test("RPC preserves distinct contracts and excludes bare method coincidences and declarations", () => {
  const files: Files = new Map([
    ["api.cs", `using Autodesk.JsonRpcGen; interface One { void open(); } interface Two { void open(); }`],
    ["calls.cpp", `AsyncIpcCallHelper::get().callAsyncIPC(&A::OneProxy::open, proxy); A::TwoProxy::open(proxy);`],
    ["impl.cpp", `class Service : public A::One {}; void Service::open(JsonRpcProxy* p) {}
       class Other : public A::Two {}; void Other::open(JsonRpcProxy* p);
       void Something::open() {}`],
  ]);
  const flows = check(files);
  assert.equal(flows.length, 1);
  assert.match(flows[0].name, /One/);
  assert.doesNotMatch(JSON.stringify(flows), /Something|Other|Two/);
});

test("RPC ignores conflicting C++ owners, including explicit and nested namespaces", () => {
  const files: Files = new Map([
    ["rpc.cs", `using Autodesk.JsonRpcGen; interface Document { void save(); }`],
    ["call.cpp", `Api::DocumentProxy::save(proxy);`],
    ["server.h", `namespace Server { namespace Docs { class Handler : public Api::Document {}; } }`],
    ["other.cpp", `namespace Other { class Handler {}; void Handler::save() {} }
       void Other::Handler::save(int x) {}
       void Handler::save() {}`],
  ]);
  assert.deepEqual(check(files), []);
  for (const code of [
    `void Server::Docs::Handler::save() {}`,
    `namespace Server::Docs { void Handler::save() {} }`,
    `using namespace Server::Docs; void Handler::save() {}`,
  ]) {
    files.set("server.cpp", code);
    const [flow] = check(files);
    assert.equal(flow.steps[2].source.file, "server.cpp");
    assert.equal(flow.steps[2].members, undefined);
  }
  files.set("duplicate.cpp", `void Server::Docs::Handler::save(int i) {}`);
  assert.deepEqual(check(files), []);
});

test("large literal sets bound graph size, report truncation and avoid sender × listener expansion", () => {
  const files: Files = new Map([
    ["large.js", `// padding\n`.repeat(50_000) + Array.from({ length: 3000 }, (_, i) =>
      `ipc.send("chan:${i}"); ipc.on("chan:${i}", f);`).join("\n")],
  ]);
  const diagnostics: string[] = [];
  const flows = ipcFlows(files, diagnostics, []);
  assert.ok(flows.length > 0 && flows.length <= 100);
  assert.ok(flows.every(f => f.steps.length <= 60));
  assert.match(diagnostics.join(" "), /IPC/i);
  const many = check(new Map([["many.js", `ipc.send("x"); ipc.on("x", f);\n`.repeat(200)]]));
  assert.ok(many.length === 1 && many[0].steps.length <= 10);
});
