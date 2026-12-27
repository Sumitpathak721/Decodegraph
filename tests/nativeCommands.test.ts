import assert from "node:assert/strict";
import test from "node:test";
import type { Files, Source } from "../shared.js";
import { nativeCommands } from "../server/nativeCommands.js";
import { nativeExperiences } from "../server/nativeExperiences.js";
import { actionTree, containsStep } from "../src/actionTree.js";

function check(files: Files) {
  const diagnostics: string[] = [];
  const commands = nativeCommands(files, diagnostics);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(commands, nativeCommands(new Map([...files].reverse()), []));
  assert.equal(new Set(commands.map(c => c.id)).size, commands.length);
  for (const c of commands) {
    for (const s of [c.source, c.factory, c.command?.source, c.command?.declaration, c.registration]) {
      if (!s) continue;
      const text = files.get(s.file)!;
      assert.ok(s.start >= 0 && s.end > s.start && s.end <= text.length);
      assert.equal(s.line, text.slice(0, s.start).split("\n").length);
    }
  }
  return commands;
}

function info(name: string, title = "Make a stamp") {
  return `Nu::Info* ${name}::info() {
    static Nu::Info details(L"${name}", _LCLZ("name", "${title}"), ToolTip(_LCLZ("hint", "More details")));
    return &details;
  }`;
}

function factory(name: string, body = "return new Studio::Stamp(this, ctx);") {
  return `Nu::CommandBase* ${name}::onCreateCommand(Context* ctx) { ${body} }`;
}

test("shared entrances reuse one trace, keep ungrouped actions and search nested choices", () => {
  const command = "StampCmdDef";
  const [item] = nativeExperiences(new Map([["tools.cpp", info(command) + factory(command)]]), [], []);
  const flow = item.trace!;
  const other = { ...flow, id: "command:other", name: "Other" };
  const [scale, custom] = flow.steps;
  flow.entrances = [["View Sketch", "Create"], ["Sheet Sketch", "Create"], ["View Sketch"], ["Marking menu", "Sketch"]];
  flow.options = [{ path: ["Scale"], step: scale.id }, { path: ["Scale", "Custom"], step: custom.id }];
  const tree = actionTree([flow, other], "");
  assert.equal(tree.count, 2);
  assert.equal(tree.root.children.get("Other actions")?.items[0].flow, other);
  for (const name of ["View Sketch", "Sheet Sketch"]) {
    const branch = tree.root.children.get(name)!;
    assert.equal(branch.items.length, 1);
    assert.equal(branch.items[0].flow, flow);
    const options = branch.items[0].options!;
    assert.equal(options.children.size, 0);
    assert.equal(options.items[0].step, scale);
    assert.equal(options.items[0].options?.items[0].step, custom);
    assert.ok(containsStep(options, custom.id));
  }
  const results = actionTree([flow, other], "custom");
  assert.equal(results.count, 1);
  assert.equal(results.root.children.get("View Sketch")?.items[0].options?.items[0].step, scale);
  assert.equal(actionTree([flow], "stamp scale custom").count, 1);
  assert.equal(results.root.children.get("Marking menu")?.children.get("Sketch")?.items[0].flow, flow);
  assert.equal(actionTree([flow], "sheet sketch").root.children.size, 1);
});

test("shared handler variants retain parameters, macro aliases, registrations and UTF-16 source spans", () => {
  const files: Files = new Map([
    ["names.h", `// 🔷\r\n#define FN_STAMP /* label */ L"STAMP"\r\n#define ALIAS FN_STAMP\r\n`],
    ["palette.cpp", `struct Palette { Studio::StarCmdDef m_star; Studio::DotCmdDef m_dot; };`],
    ["tools.cpp", `// 🌠\r\n${info("StarCmdDef", "Shiny 🌟")}\r\n
      StarCmdDef::StarCmdDef() : ToolCmdDef(info()) { acadCmdName(Ns::ToHString(ALIAS), false); }
      ${factory("StarCmdDef", String.raw`
        auto helper = new Logger();
        if (!ctx) { return nullptr; }
        Tool* tool = new Studio::Stamp(this, ctx);
        helper->acadCmdParam("wrong");
        tool->acadCmdParam("\\_star");
        return tool;`)}
      ${info("DotCmdDef")}
      DotCmdDef::DotCmdDef() { acadCmdName(FN_STAMP); }
      ${factory("DotCmdDef")}`],
  ]);
  const [star, dot] = check(files);
  const slice = (s: Source) => files.get(s.file)!.slice(s.start, s.end);
  assert.equal(star.handler, "Stamp");
  assert.equal(star.definition, "StarCmdDef");
  assert.equal(star.title, "Shiny 🌟");
  assert.equal(star.param, "\\_star");
  assert.equal(dot.param, undefined);
  assert.equal(dot.handler, star.handler);
  assert.equal(star.command?.name, "STAMP");
  assert.equal(dot.command?.name, "STAMP");
  assert.equal(slice(star.source), `_LCLZ("name", "Shiny 🌟")`);
  assert.equal(slice(star.factory), "new Studio::Stamp(this, ctx)");
  assert.equal(slice(star.registration!), "Studio::StarCmdDef m_star;");
  assert.match(slice(star.command!.source), /acadCmdName\(Ns::ToHString\(ALIAS\), false\)/);
  assert.match(slice(star.command!.declaration!), /#define FN_STAMP .*L"STAMP"/);
  files.set("tools.cpp", "\n\n" + files.get("tools.cpp"));
  assert.deepEqual(check(files).map(c => c.id), [star.id, dot.id]);
});

test("constructor and header inheritance resolve independently, including duplicate titles and overrides", () => {
  const files: Files = new Map([
    ["base.cpp", `FrameCmdDefBase::FrameCmdDefBase(Info* i) : ToolCmdDef(i), flag(false) {
        acadCmdName("FRAME");
      }
      ${factory("FrameCmdDefBase")}`],
    ["palette.hpp", `class SmallCmdDef final : public Studio::LargeCmdDef {};
      struct CustomCmdDef : public SmallCmdDef {};
      class InactiveCmdDef : public LargeCmdDef {};`],
    ["variants.cc", `LargeCmdDef::LargeCmdDef() : FrameCmdDefBase(LargeCmdDef::info()) {}
      ${info("LargeCmdDef")} ${info("SmallCmdDef")} ${info("CustomCmdDef")} ${info("InactiveCmdDef")}
      CustomCmdDef::CustomCmdDef() { acadCmdName(UNKNOWN_FRAME); }
      ${factory("CustomCmdDef", "return new CustomFrame(this, ctx);")}
      ${factory("InactiveCmdDef", "return nullptr;")}`],
  ]);
  const commands = check(files);
  assert.deepEqual(commands.map(c => [c.definition, c.title, c.handler, c.command?.name]), [
    ["LargeCmdDef", "Make a stamp", "Stamp", "FRAME"],
    ["SmallCmdDef", "Make a stamp", "Stamp", "FRAME"],
    ["CustomCmdDef", "Make a stamp", "CustomFrame", "UNKNOWN_FRAME"],
  ]);
  assert.equal(commands[1].command?.source.file, "base.cpp");
  assert.equal(commands[1].factory.file, "base.cpp");
  assert.equal(commands[1].source.file, "variants.cc");
  assert.equal(commands[2].command?.declaration, undefined);
});

test("comments, examples, test files, tooltips, unrelated allocations and ambiguous handlers are not evidence", () => {
  const fake = info("FakeCmdDef") + factory("FakeCmdDef");
  const files: Files = new Map([
    ["tests/demo.cpp", fake], ["demo.cs", fake], ["tools/WidgetTests.h", info("DemoCmdDef") + factory("DemoCmdDef")],
    ["app.cpp", `/* ${fake} */
      const char* example = R"demo(${fake})demo";
      ${info("NoFactoryCmdDef")} // ${factory("NoFactoryCmdDef")}
      ${info("QuotedCmdDef")} const char* sample = "${factory("QuotedCmdDef")}";
      ${info("HintCmdDef").replace('_LCLZ("name", "Make a stamp")', "getTitle()")} ${factory("HintCmdDef")}
      ${info("UnusedCmdDef")} ${factory("UnusedCmdDef", "auto h = new Helper(); return other;")}
      ${info("ChoiceCmdDef")} ${factory("ChoiceCmdDef", "if (ctx) return new First(); return new Second();")}
      ${info("RealCmdDef")} ${factory("RealCmdDef", `/* } */ const char* s = "}"; return new Real(ctx);`)}
      void RealCmdDef::update() { acadCmdName("NOT_A_CTOR"); }`],
  ]);
  const commands = check(files);
  assert.deepEqual(commands.map(c => c.handler), ["Real"]);
  assert.equal(commands[0].command, undefined);
});

test("a localized title constant points to its declaration, ignoring disabled code and macro bodies", () => {
  const name = "BrushCmdDef";
  const files: Files = new Map([["Brush.cpp", `#if 0
    ${info(name)} ${factory(name)}
    #else
    const Ns::IString LABEL = _LCLZ("paint", "Paint");
    ${info(name).replace('_LCLZ("name", "Make a stamp")', "LABEL")}
    ${name}::${name}() { this->acadCmdName("PAINT"); }
    #define SAMPLE \\
      ${factory(name)}
    ${factory(name, "return new Brush(this, ctx);")}
    #endif`]]);
  const [brush] = check(files);
  assert.equal(brush.title, "Paint");
  assert.equal(brush.command?.name, "PAINT");
  assert.equal(brush.source.start, files.get("Brush.cpp")!.indexOf('_LCLZ("paint"'));
  assert.equal(brush.handler, "Brush");
});

test("ambiguous constants and cyclic aliases remain symbolic; ambiguous class definitions are skipped", () => {
  const files: Files = new Map([
    ["first.h", `#define DEFAULT_NAME "ABC"\n#define LEFT RIGHT\n#define RIGHT LEFT\n`],
    ["second.h", `#define DEFAULT_NAME "DEF"\nconstexpr char NAME[] = "SIMPLE";`],
    ["commands.cpp", ["DEFAULT_NAME", "LEFT", "NAME"].map((symbol, index) => {
      const name = `Shape${index}CommandDef`;
      return `${info(name)} ${factory(name)} ${name}::${name}() { acadCmdName(${symbol}); }`;
    }).join("\n")],
    ["one.cpp", info("AmbiguousCmdDef") + factory("AmbiguousCmdDef")],
    ["two.cpp", factory("AmbiguousCmdDef")],
  ]);
  assert.deepEqual(check(files).map(c => c.command?.name), ["DEFAULT_NAME", "LEFT", "SIMPLE"]);
});

test("command output is bounded and truncation is reported", () => {
  const diagnostics: string[] = [];
  const text = Array.from({ length: 1025 }, (_, i) => info(`T${i}CmdDef`) + factory(`T${i}CmdDef`)).join("\n");
  assert.equal(nativeCommands(new Map([["large.cpp", text]]), diagnostics).length, 1024);
  assert.match(diagnostics.join(" "), /limited/);
});
