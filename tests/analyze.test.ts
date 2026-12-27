import assert from "node:assert/strict";
import test from "node:test";
import { analyze, programFor, supportedFile } from "../server/analyze.js";
import { addCallFields } from "../server/callEdits.js";
import { commandSource } from "../server/nativeCommands.js";
import { partition } from "../server/sections.js";
import { patch } from "../server/sync.js";
import { memberQuestion, type Analysis, type Files, type Source } from "../shared.js";
import { actionTree } from "../src/actionTree.js";

function text(files: Files, range: Source) {
  return files.get(range.file)!.slice(range.start, range.end);
}

test("module suffixes preserve JS/TS links, field edits, IPC and declaration filtering", () => {
  const files = new Map([
    ["ui.mjs", `import { reserve } from "./book.mjs"; export const run = () => reserve(3);`],
    ["book.mts", `export function reserve(n: number) { return n > 4; }`],
    ["main.cjs", `function ping(){ ipcRenderer.invoke("cart"); } function run(){ ping(); }`],
    ["bridge.CTS", `function listen(){ ipcMain.handle("cart", () => 1); }`],
  ]);
  for (const file of files.keys()) assert.ok(supportedFile(file));
  for (const suffix of ["ts", "mts", "cts"]) files.set(`ignored.d.${suffix}`, "function broken(");
  const program = programFor(files);
  const result = analyze(files, program);
  addCallFields(program, result.flows, result.fields);
  assert.deepEqual(result.diagnostics, []);
  checkReferences(result, files);
  const logic = result.flows.filter(f => f.kind === "logic");
  for (const file of ["ui.mjs", "main.cjs", "book.mts", "bridge.CTS"]) {
    assert.equal(logic.find(f => f.scope?.module === file)?.scope?.language,
      /js$/.test(file) ? "javascript" : "typescript");
  }
  assert.equal(logic.find(f => f.scope?.module === "ui.mjs")?.steps[1].opens,
    logic.find(f => f.scope?.module === "book.mts")?.id);
  assert.ok(result.flows.some(f => f.id.startsWith("ipc:")));
  assert.ok(result.fields.some(f => f.file === "main.cjs" && f.kind === "removeCall"));
  const limit = result.fields.find(f => f.file === "book.mts" && f.value === "4")!;
  assert.match(patch(files, result.fields, [{ id: limit.id, value: "5" }]).get("book.mts")!, /n > 5/);
});

test("extension aliases reach native grouping and existing read-only language parsers", () => {
  const native = new Map([["src/pair.c", ""], ["include/pair.hpp", ""], ["include/pair.ipp", ""]]);
  assert.ok([...native.keys()].every(commandSource));
  assert.equal(partition(native).size, 1);
  const files = new Map([
    ["build.cake", `#addin "ignored"\nvoid Build() { Run(); }`],
    ["Rakefile", "def build; 1; end"],
    ["start.rbw", "def run; 1; end"],
    ["view.phtml", "<main><?php function render() { return 2; } ?></main>"],
    ["legacy.php8", "<?php function run() { return 1; }"],
  ]);
  for (const file of files.keys()) assert.ok(supportedFile(file));
  const result = analyze(files);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields, []);
  assert.deepEqual(result.flows.filter(f => f.kind === "logic").map(f => f.scope?.language),
    ["csharp", "ruby", "ruby", "php", "php"]);
  assert.doesNotMatch(JSON.stringify(result), /ignored/);
});

test("EJS scriptlets and static DOM preserve UTF-16 spans without executing or allowing edits", () => {
  const file = "page.EJS";
  const files = new Map([[file, `<main>🧭\r\n<%# <div id="hiddenTag"> function hiddenFn() {} %>
<%%= escapedOutput %><%_ function price(n) { if (n > 4) return 1; return 2; } -%>
<% if (ready) { %><b><%= price(count) %></b><% } else { %><%- price(0) %><% } _%>
<% // inline comment %><% const path = url -%>
<a href="<%= path %>">Private label</a><script>throw Error("notRun")</script></main>`]]);
  const program = programFor(files);
  const result = analyze(files, program);
  addCallFields(program, result.flows, result.fields);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields, []);
  assert.deepEqual(result.experiences, []);
  checkReferences(result, files);
  const logic = result.flows.filter(f => f.kind === "logic");
  const script = logic.find(f => f.steps[0].label === "EJS scriptlets")!;
  const price = logic.find(f => f.steps[0].label === "price")!;
  assert.deepEqual(script.steps.filter(s => s.opens === price.id).map(s => text(files, s.source)), ["price(count)", "price(0)"]);
  assert.equal(text(files, script.steps[1].source), "ready");
  assert.equal(script.steps[1].source.line, 4);
  const declaration = script.steps.find(s => s.label === "const path = url")!;
  assert.equal(text(files, declaration.source), declaration.label);
  assert.equal(declaration.source.line, 5);
  const bold = logic.find(f => f.scope?.language === "html")!.steps.find(s => s.label === "<b>")!;
  assert.equal(text(files, bold.source), "<b>");
  assert.doesNotMatch(JSON.stringify(result), /hiddenTag|hiddenFn|escapedOutput|Private label|notRun/);
});

test("broken EJS is diagnosed without exposing unclosed tags or suppressing healthy markup", () => {
  const result = analyze(new Map([
    ["broken.ejs", "<% const invalid = ; %><main></main>"],
    ["unclosed.ejs", `<% if (ready) { <div id="privateText">`],
  ]));
  assert.match(result.diagnostics.join("\n"), /EJS scriptlets skipped/);
  assert.match(result.diagnostics.join("\n"), /Unclosed EJS tag/);
  assert.ok(result.flows.some(f => f.steps.some(s => s.label === "<main>")));
  assert.doesNotMatch(JSON.stringify(result), /privateText/);
});

test("long member checks keep their source names without exposing sensitive literals or unlocking edits", () => {
  const flag = "m_bSwitchConfigurationCmdSpawned";
  const files: Files = new Map([
    ["view.cpp", `void DrawingViewBaseCmd::onBeginAcadCmd() { if (!${flag}) run(); }`],
    ["view.ts", `class View { begin() { if (this.${flag}) run(); } }`],
    ["view.py", `def begin(self):\n    if not self.${flag}: run()\n`],
    ["View.java", `class View { void begin() { if (this.${flag}) run(); } }`],
  ]);
  const checks = analyze(files).flows.filter(f => f.kind === "logic")
    .flatMap(f => f.steps.filter(s => s.kind === "decision"));
  assert.equal(checks.length, 4);
  for (const step of checks) {
    assert.equal(step.label, text(files, step.source));
    assert.ok(memberQuestion(step.label));
    assert.deepEqual(step.fields, []);
  }
  assert.equal(memberQuestion(`!${flag}`), "Has the switch configuration command not been started?");
  assert.equal(memberQuestion(`!(this.${flag})`), memberQuestion(`!${flag}`));
  assert.equal(memberQuestion("this.isReady !== false"), "Is the value of “is ready” anything other than false?");
  assert.equal(memberQuestion("this.isReady === true"), "Is the value of “is ready” exactly true?");
  assert.equal(memberQuestion(`${"a".repeat(36)}.isReady`), undefined);
  assert.equal(memberQuestion("this->m_pDrawing == nullptr"), "Is drawing missing?");
  const hidden = analyze(new Map([["a.ts", `function check() {
    if (this.${flag} === "private value") run();
    if (this.m_password) run();
  }`]])).flows.filter(f => f.kind === "logic").flatMap(f => f.steps.filter(s => s.kind === "decision"));
  assert.deepEqual(hidden.map(s => s.label), [`this.${flag} === ‹value›`, "this.m_password"]);
  assert.ok(hidden.every(s => s.restricted && !s.fields.length));
});

test("compound conditions and calls remain readable inside long method names", () => {
  const name = "onDrawingConfigurationSelectionChanged";
  const condition = "m_selection->isConfigurationAvailable() && m_scale > 10";
  const result = analyze(new Map([
    ["view.cpp", `void ${name}() {
      #define PASSWORD "hidden data"
      if (${condition}) updateDrawingConfigurationSelection();
      if (password == R"(hidden data)") cancel();
    }`],
    ["view.ts", `function ${name}() {
      if (state.isConfigurationAvailable() && state.scale > 10) updateDrawingConfigurationSelection();
      if (password === /*hidden hint*/ \`hidden data\`) cancel();
    }`],
  ]));
  const labels = result.flows.filter(f => f.kind === "logic").flatMap(f => f.steps.map(s => s.label));
  assert.ok(labels.includes(condition));
  assert.ok(labels.includes("state.isConfigurationAvailable() && state.scale > 10"));
  assert.equal(labels.filter(s => s === "updateDrawingConfigurationSelection();").length, 2);
  assert.doesNotMatch(JSON.stringify(labels), /Sensitive expression|hidden data|hidden hint/);
});

function checkReferences({ flows, fields }: Analysis, files: Files) {
  const ids = new Set(fields.map(field => field.id));
  const flowIds = new Set(flows.map(flow => flow.id));
  assert.equal(ids.size, fields.length);
  assert.equal(flowIds.size, flows.length);
  for (const flow of flows) {
    const nodes = new Set(flow.steps.map(step => step.id));
    assert.equal(nodes.size, flow.steps.length);
    assert.equal(new Set(flow.edges.map(edge => edge.id)).size, flow.edges.length);
    for (const step of flow.steps) {
      assert.ok(text(files, step.source));
      if (step.opens) assert.ok(flowIds.has(step.opens));
      for (const id of step.fields) {
        const field = fields.find(field => field.id === id)!;
        assert.notEqual(field.kind, "invert");
        assert.equal(field.file, step.source.file);
        assert.ok(field.start >= step.source.start && field.end <= step.source.end);
      }
    }
    for (const edge of flow.edges) {
      assert.ok(nodes.has(edge.from) && nodes.has(edge.to));
      if (edge.field) assert.ok(ids.has(edge.field));
    }
  }
}

test("Jarvis-style controls, shortcuts and voice commands reach their actual handlers in the action tree", () => {
  const files = new Map([["app.pyw", `class Other:
    def send(self):
        return 0
class Panel:
    def setup(self):
        tk.Button(self, text="Send", command=self.send)
        self.entry.bind("<Return>", self.send)
        self.sendButton.clicked.connect(self.send)
    def send(self):
        if self.ready:
            return 1
        return 2
    @command(en=["time", "clock"], fr=["heure"])
    def tell_time(self):
        self.send()
`]]);
  const result = analyze(files);
  const traces = result.experiences!.flatMap(e => e.trace ?? []);
  checkReferences({ ...result, flows: [...result.flows, ...traces] }, files);
  const { root, count } = actionTree(traces, "");
  assert.equal(count, 4);
  const voice = root.children.get("Voice commands")!.items[0].flow;
  assert.equal(voice.name, "time");
  assert.match(text(files, voice.steps[0].source), /^@command/);
  for (const trace of traces.filter(t => t !== voice)) {
    assert.equal(trace.steps[1].source.line, 9);
    assert.ok(trace.steps[1].opens);
    assert.equal(trace.steps[1].opens, voice.steps[2].opens);
    assert.ok(trace.steps.every(s => !s.fields.length));
    assert.deepEqual(trace.edges.filter(e => e.label === "Yes" || e.label === "No").map(e => e.label).sort(), ["No", "Yes"]);
  }
});

test("Java, Python and XAML actions use source-specific bindings, not comments or ordinary functions", () => {
  const result = analyze(new Map([
    ["Panel.java", `class Panel {
      void setup() { save.addActionListener(this::submit); }
      @PostMapping("/submit") void submit() {}
    }`],
    ["Page.xaml", `<Button Content="Save" Click="Save_Click"/>`],
    ["Page.xaml.cs", `class Page { void Save_Click() {} }`],
    ["app.py", `# Button(text="Fake", command=demo)
def demo():
    return "button.clicked.connect(test)"
@app.get("/report")
def show_report():
    return 1
Button(text="Disabled", command=None)
Button(text="Missing", command=unknown)
`],
  ]));
  const traces = result.experiences!.flatMap(e => e.trace ?? []);
  assert.equal(traces.length, 5);
  const byName = (name: string) => traces.find(f => f.name === name)!.steps[1];
  assert.equal(byName("Save").source.file, "Page.xaml.cs");
  assert.ok(byName("show report").opens);
  assert.ok(byName("submit").opens);
  assert.equal(byName("save").opens, byName("submit").opens);
  assert.equal(byName("Missing").kind, "unknown");
});

test("prompt traces continue from the read, never from unrelated initialization", () => {
  const result = analyze(new Map([["run.py", `def main():
    prepare()
    value = input()
    if value:
        return 1
    return 0
`]]));
  const flow = result.experiences![0].trace!;
  assert.equal(flow.steps[0].source.line, 3);
  assert.ok(flow.steps.every(s => s.source.line >= 3));
  assert.equal(flow.steps.filter(s => s.kind === "result").length, 2);
});

test("single-statement prompts prefer the actual read over a synthetic End with the same span", () => {
  const result = analyze(new Map([
    ["app.py", "def ask():\n    answer = input()\n"],
    ["app.ps1", "Read-Host"],
    ["app.php", "<?php $name = $_POST['name'];"],
  ]));
  const traces = result.experiences!.flatMap(e => e.trace ?? []);
  assert.equal(traces.length, 3);
  for (const trace of traces) {
    assert.equal(trace.steps[1].kind, "action", trace.steps[0].source.file);
    assert.ok(trace.steps[1].opens);
  }
});

test("user callbacks do not resolve to shadowed names or another class's methods", () => {
  const result = analyze(new Map([
    ["app.py", `def save(): pass
def setup(save):
    Button(text="Save", command=save)`],
    ["Panel.java", `interface Panel { default void init(){ btn.setOnAction(this::save); } }
      class Other { void save() {} }`],
    ["Panel.cs", `class Panel { void Init(){ btn.Click += this.Save; } } class Other { void Save() {} }`],
    ["app.go", "package main\ntype Other struct{}\nfunc (o Other) save() {}\nfunc main() { http.HandleFunc(\"/\", save) }\n"],
  ]));
  assert.equal(result.experiences?.length, 4);
  for (const e of result.experiences!) assert.equal(e.trace!.steps[1].kind, "unknown", e.title);
});

test("large numbers of action bindings are bounded and reported", () => {
  const result = analyze(new Map([["app.py", `Button(text="Run", command=run)\n`.repeat(513)]]));
  assert.equal(result.experiences?.length, 512);
  assert.ok(result.diagnostics.some(s => s.includes("512 bindings")));
});

test("JSX event → imported TS helper → Express JS route → TS handler reuses source fields", () => {
  const files: Files = new Map([
    ["ui/Page.jsx", `import { book as send } from './http.js';
      export function Page() { return <button title="Book" onClick={() => send()}>Book</button> }`],
    ["ui/http.ts", `export const book = () => fetch('/api/bookings', {method: 'POST'});`],
    ["server.js", `import { reserve } from './reserve.js';
      app.get('/api/bookings', () => false);
      app.post('/api/bookings', reserve);`],
    ["reserve.ts", `export function reserve(n: number) { if (n < 12) return "ok"; return "full"; }`],
  ]);
  const result = analyze(files);
  assert.deepEqual(result.diagnostics, []);
  checkReferences(result, files);
  const journey = result.flows.find(flow => flow.kind === "journey")!;
  assert.deepEqual(journey.steps.map(step => step.label),
    ["<button> onClick", "onClick handler", "book", "POST /api/bookings", "reserve"]);
  const limit = result.fields.find(field => field.value === "12")!;
  const kinds = result.flows.filter(flow => flow.steps.some(step => step.fields.includes(limit.id))).map(flow => flow.kind);
  assert.deepEqual(new Set(kinds), new Set(["journey", "component", "architecture", "logic"]));
  assert.ok(result.flows.find(flow => flow.kind === "architecture")!.edges.some(edge =>
    edge.from === "ui/http.ts" && edge.to === "server.js" && edge.label === "POST /api/bookings"));
  assert.ok(!result.fields.some(field => ["Book", "POST", "/api/bookings"].includes(field.value)));
});

test("TSX named event, default GET with query, inline Express callback and recursive helper", () => {
  const files: Files = new Map([
    ["Page.tsx", `const submit = async () => await fetch('/api/items?recent=1');
      export const Page = () => <form onSubmit={submit} />;`],
    ["items.js", `router.get('/api/items', (req, res) => res.json(count(3)));
      function count(n) { if (n === 0) return 0; return count(n - 1); }`],
  ]);
  const result = analyze(files);
  checkReferences(result, files);
  assert.deepEqual(result.diagnostics, []);
  const journey = result.flows.find(flow => flow.kind === "journey")!;
  assert.deepEqual(journey.steps.map(step => step.label),
    ["<form> onSubmit", "submit", "GET /api/items", "router.get callback", "count"]);
  assert.ok(journey.edges.some(edge => edge.from === edge.to));
});

test("if/else joins only live paths, and both branch edges own the exact test range", () => {
  const files: Files = new Map([["price.ts", `function price(n: number) {
    if ( /*keep*/ n >= 20 && n !== 25 /*keep*/ ) { if (n > 90) throw Error("too high"); n -= 5; }
    else return "low";
    return n;
  }`]]);
  const result = analyze(files);
  checkReferences(result, files);
  const logic = result.flows.find(flow => flow.kind === "logic")!;
  const tests = logic.steps.filter(step => step.kind === "decision");
  assert.equal(tests.length, 2);
  for (const decision of tests) {
    const pair = logic.edges.filter(edge => edge.from === decision.id);
    assert.deepEqual(pair.map(edge => edge.label), ["Yes", "No"]);
    assert.ok(pair[0].field && pair[0].field === pair[1].field);
    const invert = result.fields.find(field => field.id === pair[0].field)!;
    assert.equal(invert.kind, "invert");
    assert.equal(invert.value, "false");
    assert.equal(text(files, invert), decision === tests[0] ? "n >= 20 && n !== 25" : "n > 90");
  }
  for (const result of logic.steps.filter(step => step.kind === "result")) {
    assert.ok(!logic.edges.some(edge => edge.from === result.id));
  }
  const end = logic.steps.find(step => step.label === "return n;")!;
  const last = logic.steps.find(step => step.label === "n -= 5;")!;
  assert.deepEqual(logic.edges.filter(edge => edge.to === end.id).map(edge => edge.from), [last.id]);
  assert.ok(logic.edges.some(edge => edge.from === tests[1].id && edge.label === "No" && edge.to === last.id));
});

test("nested loop jumps target the nearest loop and trailing if edges keep their sync fields", () => {
  const files = new Map([["run.ts", `function run(n: number) {
    while (n > 0) {
      for (;;) { if (skip) continue; break; }
      n--;
      if (stop) return n;
    }
    return 0;
  }`]]);
  const result = analyze(files);
  checkReferences(result, files);
  assert.deepEqual(result.diagnostics, []);
  const flow = result.flows.find(f => f.kind === "logic")!;
  const [entry, outer, inner, skip, again, leave, update, stop, early, end] = flow.steps;
  const edges = (id: string) => flow.edges.filter(e => e.from === id).map(e => [e.label, e.to]);
  assert.deepEqual(edges(entry.id), [[undefined, outer.id]]);
  assert.deepEqual(edges(outer.id), [["Enter", inner.id], ["Exit", end.id]]);
  assert.deepEqual(edges(inner.id), [["Enter", skip.id]]);
  assert.deepEqual(edges(again.id), [["Continue", inner.id]]);
  assert.deepEqual(edges(leave.id), [["Break", update.id]]);
  assert.deepEqual(edges(stop.id), [["Yes", early.id], ["No", outer.id]]);
  assert.deepEqual(edges(early.id), []);
  const back = flow.edges.find(e => e.from === stop.id && e.to === outer.id)!;
  const changed = patch(files, result.fields, [{ id: back.field!, value: "true" }]);
  assert.match(changed.get("run.ts")!, /if \(!\(stop\)\)/);
  assert.deepEqual(analyze(changed).fields.map(f => f.id), result.fields.map(f => f.id));
});

test("literal guards skip dead bodies and empty infinite loops never fall through", () => {
  const result = analyze(new Map([["spin.js", `function spin() {
    while (false) unreachable();
    while (true) {}
    return 10;
  }`]]));
  const flow = result.flows.find(f => f.kind === "logic")!;
  const [entry, skip, spin] = flow.steps;
  assert.deepEqual(flow.edges.map(e => [e.from, e.label, e.to]), [
    [entry.id, undefined, skip.id], [skip.id, "Exit", spin.id], [spin.id, "Repeat", spin.id],
  ]);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields, []);
});

test("opaque breaks can exit a constant loop without treating nested breaks as exits", () => {
  const files = new Map([["run.ts", `
    function run() { while (true) { try { break; } finally { cleanup(); } } return 42; }
    function spin() { while (true) {
      try { for (;;) break; switch (n) { default: break; } } finally { cleanup(); }
    } return 99; }
  `]]);
  const result = analyze(files);
  checkReferences(result, files);
  const [run, spin] = result.flows.filter(f => f.kind === "logic");
  const [, head, opaque, after] = run.steps;
  assert.equal(opaque.kind, "unknown");
  assert.equal(after?.label, "return 42;");
  assert.deepEqual(run.edges.filter(e => e.from === opaque.id).map(e => [e.label, e.to]),
    [["Possible fallthrough", head.id], ["Possible break", after.id]]);
  assert.ok(!run.edges.some(e => e.label === "Exit"));
  assert.ok(!spin.steps.some(s => s.kind === "result"));
});

test("a React loop is visible in logic but never unrolled into invented outcomes", () => {
  const result = analyze(new Map([["run.jsx", `const view = <button onClick={() => {
    while (confirm("Again?")) alert("Running.");
    alert("Finished.");
  }}>Run</button>`]]));
  const flow = result.flows.find(f => f.kind === "logic")!;
  assert.ok(flow.edges.some(e => e.label === "Repeat" && e.to === flow.steps[1].id));
  const [action] = result.experiences!;
  assert.deepEqual(action.paths.map(p => [p.status, p.steps]), [["unknown", []]]);
  assert.ok(!action.partial);
});

test("only safe literal values and comparison operators are offered, with stable IDs after edits", () => {
  const code = `import thing from "package";
    const render = (n: number) => {
      const password = "redacted";
      const headers = { authorization: "sensitive" };
      const module = require("lib");
      const info = { "name": 'a\\nb', ready: true, [42]: false };
      const item = info["name"];
      const page = <input type="text" placeholder="sample" />;
      const url = "/api/bookings";
      const result = fetch(url, { method: "POST" });
      if (n <= 1.25) return "small";
      return \`not an editable string\`;
    };`;
  const files: Files = new Map([["ui.tsx", code]]);
  const result = analyze(files);
  checkReferences(result, files);
  const values = result.fields.filter(field => field.kind !== "invert");
  assert.deepEqual(values.map(field => field.value), ["a\nb", "true", "false", "<=", "1.25", "small"]);
  assert.equal(text(files, values[0]), "'a\\nb'");
  assert.deepEqual(values[3].options, ["<", "<=", ">", ">=", "===", "!=="]);
  const changed = analyze(new Map([["ui.tsx", code.replace("1.25", "123456").replace("true", "false")]]));
  assert.deepEqual(changed.flows.map(flow => flow.steps.map(step => step.id)),
    result.flows.map(flow => flow.steps.map(step => step.id)));
  assert.deepEqual(changed.fields.map(field => field.id), result.fields.map(field => field.id));
});

test("signed expressions are not positive fields and graph numbers require plain decimal edits", () => {
  const files = new Map([["math.ts", `const f = (n: number) => [-2, +3, -(4), 1e3, 0x10, 1_000, n - 0.5];`]]);
  const { fields } = analyze(files);
  assert.deepEqual(fields.map(field => field.value), ["0.5"]);
  const id = fields[0].id;
  for (const value of ["-1", "+2", "01", ".5", "2.", "1e3", "0x10", "1_000", "9".repeat(350)]) {
    assert.throws(() => patch(files, fields, [{ id, value }]), /Invalid number/);
  }
  const changed = patch(files, fields, [{ id, value: "12.50" }]);
  assert.equal(analyze(changed).fields.find(field => field.id === id)?.value, "12.50");
});

test("comparison chains preserve operator precedence while isolated comparisons retain all options", () => {
  const files = new Map([["compare.js", `const f = (a,b,c) => [a === b < c, a > b !== c, a < 2, (a < b) === c];`]]);
  const { fields } = analyze(files);
  const operators = fields.filter(field => field.kind === "operator");
  const relation = ["<", "<=", ">", ">="];
  const equality = ["===", "!=="];
  const all = [...relation, ...equality];
  assert.deepEqual(operators.map(field => field.options), [equality, relation, relation, equality, all, all, all]);
  assert.throws(() => patch(files, fields, [{ id: operators[1].id, value: "===" }]), /Invalid operator/);
  assert.throws(() => patch(files, fields, [{ id: operators[0].id, value: "<" }]), /Invalid operator/);
});

test("nested callbacks own their fields but never create overlapping invert edits", () => {
  const files: Files = new Map([["nested.js", `function check(list) {
    if (list.some(x => { if (x < 7) return true; return false; })) return "ok";
  }`]]);
  const result = analyze(files);
  checkReferences(result, files);
  assert.equal(result.fields.filter(field => field.kind === "invert").length, 1);
  assert.equal(result.fields.filter(field => field.value === "7").length, 1);
  assert.equal(result.flows.filter(flow => flow.kind === "logic").length, 2);
});

test("sync consumes the same branch and literal IDs, including UTF-16 offsets and nested edits", () => {
  const file = "check.ts";
  const code = `/* 🧭 */ function check(n: number) { if (n < 2) return 'ok'; return 'wait'; }`;
  const files: Files = new Map([[file, code]]);
  const { fields, flows } = analyze(files);
  const branch = flows.find(flow => flow.kind === "logic")!.edges.find(edge => edge.label === "Yes")!;
  const changed = patch(files, fields, [
    { id: branch.field!, value: "true" },
    { id: fields.find(field => field.kind === "number")!.id, value: "200" },
    { id: fields.find(field => field.kind === "operator")!.id, value: "<=" },
    { id: fields.find(field => field.value === "ok")!.id, value: "it's fine" },
  ]);
  assert.equal(changed.get(file), code.replace("n < 2", "!(n <= 200)").replace("ok", "it\\'s fine"));
  assert.equal(files.get(file), code);
  assert.deepEqual(analyze(changed).fields.map(field => field.id), fields.map(field => field.id));
});

test("resolves named callbacks by lexical scope, without executing the module", () => {
  const files: Files = new Map([["app.js", `
    throw new Error("must not run");
    const format = () => "unrelated";
    app . post('/api/process', function process(req, res) {
      const format = item => item + 10;
      return res.json(req.body.map(format));
    });`]]);
  const result = analyze(files);
  assert.deepEqual(result.diagnostics, []);
  const journey = result.flows.find(flow => flow.kind === "journey")!;
  assert.deepEqual(journey.steps.map(step => step.label), ["POST /api/process", "process", "format"]);
  const callback = journey.steps[2];
  assert.deepEqual(result.fields.filter(field => callback.fields.includes(field.id)).map(field => field.value), ["10"]);
});

test("dynamic, ambiguous and missing targets remain explicitly unresolved; malformed files are skipped", () => {
  const files: Files = new Map([
    ["broken.ts", `function fail( {`],
    ["events.jsx", `const click = () => { fetch(path); fetch('/duplicate'); missing(); };
       const View = () => <button onClick={click} />;`],
    ["app.js", `app.get('/duplicate', () => 1); app.get('/duplicate', () => 2); app.post(path, handler);`],
  ]);
  const result = analyze(files);
  checkReferences(result, files);
  const journey = result.flows.find(flow => flow.kind === "journey")!;
  assert.equal(journey.steps.filter(step => step.kind === "unknown").length, 3);
  assert.ok(!journey.steps.some(step => step.source.file === "app.js"));
  assert.ok(result.diagnostics.some(note => note.includes("broken.ts:1: Syntax error")));
  assert.ok(result.diagnostics.some(note => note.includes("Unresolved POST route")));
});
