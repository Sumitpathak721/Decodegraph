import assert from "node:assert/strict";
import test from "node:test";
import type { Files } from "../shared.js";
import { drawingDispatch } from "../server/drawingDispatch.js";
import { ipcFlows } from "../server/ipc.js";
import { nativeExperiences } from "../server/nativeExperiences.js";

const files: Files = new Map([
  ["ui.cc", `// 📐
    void DrawingCmd::onBegin() {
      if (!m_acadCmdName.empty() && !isCmdStartedFromAcad()) { onBeginAcadCmd(); }
    }
    void DrawingCmd::onBeginAcadCmd() { execAcadCmdString(globalAcadCmdName(), acadCmdParam()); }
    void DrawingCmd::execAcadCmdString(const Ns::HString& name, const Ns::HString& options, bool nested) {
      CommandContext* ctx = commandContext();
      if (!ctx) return;
      HString line = name;
      if (options != "") line += " " + options;
      AcCoreServer::get()->execAcadDrawingCmdString(name, line, commandContext()->asset(), nested);
    }`],
  ["server.cpp", `
    void unrelated() { SyncIpcCallHelper::call(&AcFD::FusionDocInteropProxy::executeCommand, other); }
    int AcCoreServer::execAcadDrawingCmdString(const HString& name, const HString& line, Asset* doc, bool nested, bool ui) {
      auto channel = coreViewProxy(doc);
      if (!channel) return 1;
      std::vector<std::string> batch;
      batch.push_back(line);
      AcCoreAcadCommandMgr::get()->addUncompletedAcadCommand(doc, name);
      int result = 0;
      try { result = SyncIpcCallHelper::call(&AcFD::FusionDocInteropProxy::executeCommand, channel, batch, nested, ui); }
      catch (...) { result = 0; }
      return 0;
    }
    void AcCoreServer::completeAcadCommand(Asset* doc) { endAcadCmd(true, doc); }
    void AcCoreServer::endAcadCmd(bool finish, Asset* doc) {
      auto p = coreViewProxy(doc);
      if (!p) return;
      try {
        if (finish) AsyncIpcCallHelper::get().callAsyncIPC_Int(&AcFD::FusionDocInteropProxy::completeCommand, p);
        else AsyncIpcCallHelper::get().callAsyncIPC_Int(&AcFD::FusionDocInteropProxy::cancelCommand, p);
      } catch (...) { return; }
    }`],
  ["wire.cs", `using Autodesk.JsonRpcGen; interface FusionDocInterop {
    [Sync][ScriptFunctionFlags((int)Flags.RequiresDocument)] int executeCommand(string[] lines, bool nested, bool ui);
    [Async][ScriptFunctionFlags((int)Flags.RequiresDocument)] int completeCommand();
  }`],
  ["bridge.cpp", `class Bridge : public AcFD::FusionDocInterop {};
    int Bridge::executeCommand(Proxy* p, const std::vector<std::string /*utf8*/>& lines, bool nested, bool ui) {
      return doFDExecuteCommand(lines, nested, ui);
    }
    int Bridge::completeCommand(Proxy* p) { return doFDCompleteCommand(); }`],
  ["core.cxx", String.raw`
    int doFDExecuteCommand(const List& lines, bool nested, bool ui) {
      if (lines.size() < 1) return 0;
      if (!AcApApp::theApp()->isGUIEnabled()) return 0;
      AcString text;
      if (nested) text += "'"; else text += "^C^C";
      for (int i = 0; i < lines.size(); ++i) {
        AcString part(ACJS_A2T(lines[i].c_str()));
        text += part;
        if (text.right(1) != L"\n") text += /*MSG0*/L"\n";
      }
      auto mode = mgr.updateCurentAcadCmdMode(ui);
      if (Acad::eOk == acedSendMenuStringToExecute(curDoc(), text, true)) { return 1; }
      return 0;
    }
    int doFDCompleteCommand() {
      if (Acad::eOk == acDocManager->sendStringToExecute(curDoc(), _T(/*MSG0*/"\n"), false, false, AcFusionServiceHost::echoCommandLine()))
        return 1;
      return 0;
    }`],
]);

test("drawing commands follow the matching sender, generated contract, engine input and distinct return values", () => {
  const { start, complete } = drawingDispatch(files, ipcFlows(files, [], []));
  const all = [...start, ...complete];
  assert.equal(new Set(all.map(s => s.id)).size, all.length);
  for (const { source: { file, start, end, line }, fields } of all) {
    const text = files.get(file)!;
    assert.ok(start >= 0 && start < end && end <= text.length);
    assert.equal(line, text.slice(0, start).split("\n").length);
    assert.deepEqual(fields, []);
  }
  const labels = start.map(s => s.label).join(" ");
  assert.match(labels, /named command.*active command.*options.*outgoing list.*in progress.*reply.*receiver.*drawing engine/);
  assert.match(labels, /empty.*disabled.*interrupt.*Copy the input.*Enter.*mode.*current drawing.*Return 1.*otherwise 0.*server returns 0/);
  assert.match(complete.map(s => s.label).join(" "), /completion.*separate request.*receiver.*Send Enter.*Return 1/);
  assert.deepEqual(complete.slice(-4).map(s => s.source.file), ["wire.cs", "bridge.cpp", "core.cxx", "core.cxx"]);
});

test("missing edges, comments, cancellation and different inputs cannot establish a handoff", () => {
  const partial = drawingDispatch(files, []);
  assert.ok([...partial.start, ...partial.complete].every(s => ["ui.cc", "server.cpp"].includes(s.source.file)));
  assert.match(partial.start.at(-1)!.label, /server returns 0/);
  const changed = new Map(files);
  changed.set("ui.cc", files.get("ui.cc")!.replace("onBeginAcadCmd();", "/* onBeginAcadCmd(); */"));
  changed.set("server.cpp", files.get("server.cpp")!.replace("endAcadCmd(true", "endAcadCmd(false"));
  assert.deepEqual(drawingDispatch(changed, ipcFlows(changed, [], [])), { start: [], complete: [] });
  changed.set("ui.cc", files.get("ui.cc")!);
  changed.set("bridge.cpp", files.get("bridge.cpp")!.replace("Command(lines,", "Command(other,"));
  assert.ok(!drawingDispatch(changed, ipcFlows(changed, [], [])).start.some(s => s.source.file === "core.cxx"));
});

test("a different payload or key is not evidence of submitting the command or pressing Enter", () => {
  const changed = new Map(files);
  changed.set("core.cxx", files.get("core.cxx")!.replace("lines[i]", "other[i]").replace('_T(/*MSG0*/"\\n")', '_T("\\3")'));
  const { start, complete } = drawingDispatch(changed, ipcFlows(changed, [], []));
  assert.ok(![...start, ...complete].some(s => s.source.file === "core.cxx" && s.kind === "result"));
});

function placement() {
  const repo = new Map(files);
  repo.set("Latest.cpp", `
    class LayoutCmd : public DrawingCmd {};
    LayoutCmdDef::LayoutCmdDef() { acadCmdName("PLACE"); }
    Nu::Info* LayoutCmdDef::info() {
      static Nu::Info info(L"PlaceTool", _LCLZ("tool", "Place a grid"), icon);
      return &info;
    }
    Tool* LayoutCmdDef::onCreateCommand(Context* c) { return new LayoutCmd(this, c); }`);
  repo.set("register.cpp", `
    #define G_CMD_GRID _T("PLACE")
    void init() { app->setCommandRegistration(group, AcString(G_CMD_GRID), local, flags, Grid::insert); }`);
  repo.set("grid.cpp", `
    void Grid::insert() { Grid cmd; cmd.executeCommand(); }
    void Grid::executeCommand() { Status es = doInsert(); }
    Status Grid::doInsert() {
      Status es = Grid::createTable(pTable, pDb, prompt);
      if (!eOkVerify(es)) return es;
      auto status = pfnAcTableJig(pDb, pTable, prompt, x, y);
      if (status != AcEdJig::DragStatus::kCancel) { es = postToDb(pTable); }
      return es;
    }`);
  return repo;
}

function action(repo: Files) {
  return nativeExperiences(repo, ipcFlows(repo, [], []), [])[0];
}

test("command choice, IPC, placement and cancel use the same evidence without treating a reply as input", () => {
  const repo = placement();
  const { paths, trace, title } = action(repo);
  assert.equal(title, "Place a grid");
  assert.ok(trace);
  assert.ok(paths.some(p => p.result.includes("without inserting")));
  assert.doesNotMatch(JSON.stringify(paths), /Grid::|\.cs|\.cpp|Proxy|pTable/);
  const sources = trace.steps.map(s => s.source.file);
  for (const file of repo.keys()) assert.ok(sources.includes(file), file);
  for (const step of trace.steps) {
    const { file, start, end, line } = step.source;
    const text = repo.get(file)!;
    assert.ok(end > start && end <= text.length);
    assert.equal(line, text.slice(0, start).split("\n").length);
    const out: number = trace.edges.filter(e => e.from === step.id).length;
    if (step.kind === "decision") assert.equal(out, 2);
    if (step.label.includes("server returns")) assert.equal(out, 0);
  }
});

test("a registered name alone, invalid contract or replaced input cannot establish insertion", () => {
  for (const [file, from, to] of [
    ["wire.cs", "int executeCommand", "void executeCommand"],
    ["core.cxx", "auto mode", "text.clear(); auto mode"],
    ["core.cxx", "text += part;", "text += part; text.clear();"],
    ["bridge.cpp", "return doFDExecuteCommand", "return someOtherCommand"],
  ]) {
    const repo = placement();
    repo.set(file, repo.get(file)!.replace(from, to));
    const result = action(repo);
    assert.ok(result.paths.every(p => p.status === "unknown"));
    assert.ok(!result.trace!.steps.some(s => s.source.file === "grid.cpp"));
  }
});
