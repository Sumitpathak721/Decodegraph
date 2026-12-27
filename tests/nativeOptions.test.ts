import assert from "node:assert/strict";
import test from "node:test";
import { nativeExperiences } from "../server/nativeExperiences.js";

const base = `
  Nu::Info* DrawingViewBaseCmdDef::info() {
    static Nu::Info details(L"View", _LCLZ("title", "Base View"));
    return &details;
  }
  DrawingViewBaseCmdDef::DrawingViewBaseCmdDef() { acadCmdName("VIEWBASE"); }
  Nu::CommandBase* DrawingViewBaseCmdDef::onCreateCommand(Context* ctx) {
    return new DrawingViewBaseCmd(this, ctx);
  }
  void DrawingViewBaseCmd::onBeginAcadCmd() { setupViewBaseCmd(); }
  void DrawingViewBaseCmd::setupViewBaseCmd() { execAcadCmdString(globalAcadCmdName(), commandString); }
  void DrawingViewBaseCmd::onBegin() { mgr->executeCommand(SwitchConfigurationCmdDef::info()->key(), ctx); }
  void DrawingViewBaseCmd::onResume() {
    if (!selectedRowId.empty()) { apply(); } else { cancelAndEndCommand(); }
  }
  void DrawingViewBaseCmd::onSubCreateCommandInputs(Set* pInputSet) {
    addReferenceInput(pInputSet);
    addRepresentationInput(pInputSet);
    addViewAppearance(pInputSet);
  }
  void DrawingViewBaseCmd::onGroupViewAppearance(Set* pInputSet) {
    m_inputOrientation = createInputOrientation(pInputSet, sourceId);
  }
  void DrawingViewBaseCmd::onSubCommandInputEventSink(Event* inputEventArgs) {
    DrawingViewCmd::onSubCommandInputEventSink(inputEventArgs);
    if (pInput == m_inputOrientation) handleOrientationInputValueChanged();
    if (pInput == m_inputReference) handleReferenceInputValueChanged();
    if (pInput == m_inputRepresentation) handleRepresentationInputValueChanged();
  }`;

const shared = `
  void DrawingViewCmd::addViewAppearance(Set* pInputSet) {
    onGroupViewAppearance(pInputSet);
    m_inputScale = createInputScale(pInputSet);
    m_inputViewStyle = createInputViewStyle(pInputSet);
    m_improveViewQuality = createInputImproveViewQuality(pInputSet);
  }
  void DrawingViewCmd::onSubCommandInputEventSink(Event* inputEventArgs) {
    if (pInput == m_inputScale) {
      if (known) scale = m_scaleValues[value];
      else api->parseScale(value.c_str(), asset(), scale);
    } else if (pInput == m_inputViewStyle) {
      if (shaded) m_improveViewQuality->show();
    } else if (pInput == m_improveViewQuality) { updateQuality(); }
  }`;

function analyze(tool = base, controls = shared) {
  const files = new Map([["base.cpp", tool], ["controls.cpp", controls]]);
  const [experience] = nativeExperiences(files, [], []);
  const trace = experience.trace;
  assert.ok(trace);
  return { files, trace, paths: experience.paths };
}

test("view choices reuse the configuration decision and branch without changing placement paths", () => {
  const { files, trace, paths } = analyze();
  const options = trace.options!;
  assert.deepEqual(options.map(o => o.path.join("/")), [
    "Change configuration", "Orientation", "Reference", "Representation",
    "Scale", "Scale/Choose a preset", "Scale/Enter a custom scale",
    "View style", "View style/Improve shaded view quality",
  ]);
  assert.deepEqual(paths, analyze(base, "").paths);
  assert.equal(trace.steps.filter(s => s.kind === "decision").length, 1);
  for (const { step, path } of options) {
    const target = trace.steps.find(s => s.id === step)!;
    const { file, start, end, line } = target.source;
    const text = files.get(file)!;
    assert.ok(start >= 0 && end > start && end <= text.length);
    assert.equal(line, text.slice(0, start).split("\n").length);
    if (path[0] === "Change configuration") {
      assert.equal(target.kind, "decision");
      assert.ok(trace.edges.some(e => e.to === step && e.label !== "Optional"));
      continue;
    }
    const parent = path.length === 2
      ? options.find(o => o.path.length === 1 && o.path[0] === path[0])?.step
      : trace.steps.find(s => s.label === "Create DrawingViewBaseCmd")?.id;
    assert.ok(trace.edges.some(e => e.from === parent && e.to === step));
  }
});

test("other verified placement handlers only inherit shared controls", () => {
  for (const kind of ["Detail", "Section", "Auxiliary"]) {
    const { trace } = analyze(base.replaceAll("DrawingViewBaseCmd", `DrawingView${kind}Cmd`));
    assert.deepEqual(trace.options?.filter(o => o.path.length === 1).map(o => o.path[0]), ["Scale", "View style"]);
  }
});

test("missing chooser, commented handlers and unforwarded events do not imply choices", () => {
  const partial = base.replace("mgr->executeCommand", "mgr->otherCommand")
    .replace("DrawingViewCmd::onSubCommandInputEventSink", "// DrawingViewCmd::onSubCommandInputEventSink")
    .replace("handleReferenceInputValueChanged();", "/* handleReferenceInputValueChanged(); */ return;");
  assert.deepEqual(analyze(partial).trace.options?.map(o => o.path), [["Orientation"], ["Representation"]]);
  assert.equal(analyze(base.replaceAll("DrawingViewBaseCmd", "OtherCmd")).trace.options, undefined);
});
