import assert from "node:assert/strict";
import test from "node:test";
import { actionMenus } from "../server/actionMenus.js";
import { nativeCommands } from "../server/nativeCommands.js";

function command(name: string, key: string, title = name, acad = name, param = "") {
  return `Nu::Info* ${name}CmdDef::info() { static Nu::Info i(${key}, _LCLZ("Ignored", "${title}")); return &i; }
    ${name}CmdDef::${name}CmdDef() { acadCmdName("${acad}"); }
    Nu::CommandBase* ${name}CmdDef::onCreateCommand() { auto p = new GeometryCmd(this);
      ${param ? `p->acadCmdParam("${param}");` : ""} return p; }`;
}

function menus(cpp: string, toolbar = "", marking = "") {
  const files = new Map([["commands.cpp", cpp], ["Toolbar/TabToolbars.xml", toolbar], ["MarkingMenus.xml", marking]]);
  return actionMenus(files, nativeCommands(files, []));
}

test("shared drawing tools and registered variants belong to each editor; finishes stay contextual", () => {
  const editors = ["Sheet Sketch", "View Sketch", "Border", "Title Block"];
  const cpp = command("Arc", 'L"FusionDrawingArcCommand"', "3-Point Arc", "ARC") +
    command("Center", 'L"FusionDrawingArcCenterCommand"', "ArcCenter", "ARC", "_C") +
    command("Other", 'L"FusionDrawingArcOtherCommand"', "Other", "ARC", "_X") +
    command("Rectangle", 'L"Rect"', "2-Point Rectangle") +
    `CenterCmdDef m_center;` +
    editors.map((name, i) => command(`Close${i}`, `"Finish${i}"`, i < 2 ? "Finish Sketch" : `Finish ${name}`, "CLOSE")).join("");
  const result = menus(cpp, `<Toolbars><CommandToolbar>
    ${editors.map((name, i) => `<Tab Id="${["Sketch", "ViewSketch", "Border", "TitleBlock"][i]}Tab"
      _LCLZText="${i < 2 ? "SKETCH" : name.toUpperCase()}" Panels="DrawingPanel" ContextualFinishId="Finish${i}"/>`).join("")}
    <Tab Id="DrawingTab" Panels="BlockPanel"/>
    <Panel Id="BlockPanel"><Controls><Button Id="Finish0"/><Button Id="Finish2"/></Controls></Panel>
    <Panel Id="DrawingPanel" _LCLZText="Create">
      <Controls><Button Id="FusionDrawingArcCommand"/><Button Id="Rect"/></Controls>
      <PanelDropdown><Button Id="Rect"/></PanelDropdown>
    </Panel></CommandToolbar></Toolbars>`);
  for (const name of ["Arc", "Center", "Rectangle"]) {
    assert.deepEqual(result.get(`native:${name}CmdDef`), editors.map(editor => [editor, "Create"]));
  }
  editors.forEach((editor, i) => assert.deepEqual(result.get(`native:Close${i}CmdDef`), [[editor]]));
  assert.equal(result.size, 7);
});

test("Info aliases join nested dropdowns and marking menus without merging environments", () => {
  const cpp = `#define KEY L"Note"
    #define ALIAS KEY
    ${command("Text", "Ns::ToIString(ALIAS)")}${command("Line", '"Line"')}`;
  const result = menus(cpp, `<Toolbars><CommandToolbar>
    <Tab Id="DrawingTab" Panels="SymbolsPanel"/>
    <Panel Id="SymbolsPanel"><PanelDropdown><DropDownButton _LCLZText="Sketch Symbol">
      <Button Id="Note"/></DropDownButton></PanelDropdown></Panel></CommandToolbar></Toolbars>`,
    `<Menus><MarkingMenu EnvId="FusionDrawingEnvironment"><Menu TypeId="BaseMenu">
      <MenuItem Text="LOCID=Group"><LOC _LCLZText="Annotation"/><MenuItem Id="Note"/><MenuItem Id="Line"/></MenuItem>
    </Menu></MarkingMenu><MarkingMenu EnvId="FusionDrawingTemplateEnvironment">
      <Menu TypeId="Overflow"><MenuItem Id="Note"/></Menu></MarkingMenu></Menus>`);
  const shared = ["Marking Menu", "Drawing", "Annotation"];
  assert.deepEqual(result.get("native:TextCmdDef"), [shared, ["Marking Menu", "Drawing Template", "Overflow"],
    ["Drawing", "Symbols", "Sketch Symbol"]]);
  assert.deepEqual(result.get("native:LineCmdDef"), [shared]);
});

test("ambiguous keys, comments, localization keys, unresolved symbols and malformed XML are not links", () => {
  const cpp = command("One", '"Duplicate"') + command("Two", '"Duplicate"') +
    command("Three", "MISSING") + command("Four", '"Actual"');
  const bar = `<Toolbars><Toolbar Id="QAT"><Button Id="Duplicate"/><Button Id="MISSING"/>
    <Button Id="Ignored"/><!-- <Button Id="Actual"/> --></Toolbar></Toolbars>`;
  const marking = `<Menus><MarkingMenu EnvId="Drawing"><Menu><MenuItem Id="Actual"/></Menu></MarkingMenu></Menus>`;
  assert.equal(menus(cpp, bar, marking + "<").size, 0);
  assert.equal(menus(cpp, bar, "<!DOCTYPE Menus>" + marking).size, 0);
});
