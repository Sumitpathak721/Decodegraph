import assert from "node:assert/strict";
import test from "node:test";
import { otherLanguage, parseOther } from "../server/polyglot.js";

test("recognizes only supported source extensions", () => {
  for (const ext of ["c", "cpp", "hpp", "cc", "cxx", "h", "hh", "hxx", "C++", "h++", "inl", "ipp", "tpp", "ixx", "cppm"]) {
    assert.equal(otherLanguage(`src/a.${ext}`), "cpp");
  }
  assert.equal(otherLanguage("app.PY"), "python");
  assert.equal(otherLanguage("Main.java"), "java");
  for (const file of ["a.py.txt", "java", "script.ts", "x.c.bak", "cpp/foo"]) assert.equal(otherLanguage(file), undefined);
});

test("C sources use C++ logic and Python windowed scripts keep package names", () => {
  const files = new Map([
    ["run.c", "int main(void) { return 3; }"],
    ["tool/__init__.PYW", "def launch(): return 2"],
  ]);
  const result = parseOther(files);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.steps.map(step => step.label), ["run.c::main", "tool.launch"]);
  assert.deepEqual(result.entries, [result.steps[0]]);
  assert.deepEqual(result.fields.map(field => files.get(field.file)!.slice(field.start, field.end)), ["3", "2"]);
});

const examples = [
  {
    file: "shop/service.py", language: "python", module: "shop.service",
    code: `# 🧭
class Price:
    def run(self, x):
        if x >= 12:
            return self.helper()
        else:
            return 2
        return 99
    def helper(self):
        return 1`,
  },
  {
    file: "Price.java", language: "java", module: "shop.service",
    code: `/* 🧭 */ package shop.service; class Price {
      int run(int x) { if (x >= 12) return this.helper(); else return 2; return 99; }
      int helper() { return 1; }
    }`,
  },
  {
    file: "price.cpp", language: "cpp", module: "shop::service",
    code: `/* 🧭 */ namespace shop::service { struct Price {
      int run(int x) { if (x >= 12) return this->helper(); else return 2; return 99; }
      int helper() { return 1; }
    }; }`,
  },
];

for (const { file, code, language, module } of examples) {
  test(`${language}: qualified scope, equivalent control flow, navigation and exact stable fields`, () => {
    const result = parseOther(new Map([[file, code]]));
    assert.deepEqual(result.diagnostics, []);
    const [run, helper] = result.steps;
    const [flow] = result.logic;
    assert.deepEqual(run.scope, { language, module, containers: ["Price"], wrappers: [] });
    assert.equal(run.label, [module, "Price", "run"].join(language === "cpp" ? "::" : "."));
    assert.equal(flow.id, run.opens);
    assert.deepEqual(flow.scope, run.scope);
    assert.deepEqual(flow.steps.map(s => s.kind), ["entry", "decision", "result", "result"]);
    assert.deepEqual(flow.edges.map(e => e.label), [undefined, "Yes", "No"]);
    assert.deepEqual(result.links.map(e => [e.from, e.label, e.to]), [[run.id, "calls", helper.id]]);
    assert.equal(flow.steps[2].opens, helper.opens);
    assert.deepEqual(result.fields.map(f => f.value), ["12", "2", "1"]);
    for (const step of flow.steps) {
      assert.deepEqual(step.scope, run.scope);
      assert.ok(code.slice(step.source.start, step.source.end));
    }
    for (const f of result.fields) {
      assert.equal(f.kind, "number");
      assert.equal(f.integerOnly, true);
      assert.equal(code.slice(f.start, f.end), f.value);
      assert.equal(f.line, code.slice(0, f.start).split("\n").length);
      const owner = result.steps.find(s => s.fields.includes(f.id))!;
      const step = result.logic.find(l => l.id === owner.opens)!.steps.find(s => s.fields.includes(f.id))!;
      assert.ok(f.id.startsWith(step.id));
      assert.ok(step.source.start <= f.start && step.source.end >= f.end);
    }
    const updated = parseOther(new Map([[file, code.replace("12", "123456")]]));
    assert.deepEqual(updated.fields.map(f => f.id), result.fields.map(f => f.id));
    assert.deepEqual(updated.links, result.links);
  });
}

test("Python decorator references, nested definitions and multiple elif paths stay distinct", () => {
  const result = parseOther(new Map([["pkg/jobs.py", `
def audit(fn):
    def wrapper():
        return fn()
    return wrapper

@audit
@framework.route("not a label")
def main(x):
    def inner():
        return 5
    if x > 4: return inner()
    elif x > 3: return 3
    elif x > 2: x = 1
    else: return 0
    return x
`]]));
  const [audit, wrapper, main, inner] = result.steps;
  assert.deepEqual(wrapper.scope?.containers, ["audit"]);
  assert.deepEqual(main.scope?.wrappers, ["audit", "framework.route"]);
  assert.deepEqual(inner.scope?.containers, ["main"]);
  assert.deepEqual(result.entries, [main]);
  assert.deepEqual(result.links.map(e => [e.from, e.label, e.to]), [
    [audit.id, "wraps", main.id], [main.id, "calls", inner.id],
  ]);
  const logic = result.logic.find(f => f.id === main.opens)!;
  assert.equal(logic.steps.filter(s => s.kind === "decision").length, 3);
  const final = logic.steps.at(-1)!;
  assert.equal(final.label, "return x");
  assert.deepEqual(logic.edges.filter(e => e.to === final.id).map(e => e.from),
    [logic.steps.find(s => s.label === "x = 1")!.id]);
});

test("main loops enter the body, repeat or continue at the guard, and exit only via false or break", () => {
  const body = `while (x > 0) { if (stop) break; if (skip) continue; if (done) return 1; tick(); } return 2;`;
  const result = parseOther(new Map([
    ["a.cpp", `int main(int x) { ${body} } void tick() {}`],
    ["A.java", `class A { static int main(int x) { ${body} } static void tick() {} }`],
    ["a.py", `def main(x):
    while x > 0:
        if stop: break
        if skip: continue
        if done: return 1
        tick()
    return 2
def tick(): pass`],
  ]));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.entries.length, 3);
  for (const main of result.entries) {
    const flow = result.logic.find(f => f.id === main.opens)!;
    const label = (id: string) => flow.steps.find(s => s.id === id)!.label.replace(/;$/, "");
    assert.deepEqual(flow.edges.map(e => [label(e.from), e.label, label(e.to)]), [
      [main.label, undefined, "x > 0"], ["x > 0", "Enter", "stop"], ["stop", "Yes", "break"],
      ["stop", "No", "skip"], ["skip", "Yes", "continue"], ["continue", "Continue", "x > 0"],
      ["skip", "No", "done"], ["done", "Yes", "return 1"], ["done", "No", "tick()"],
      ["tick()", "Repeat", "x > 0"], ["x > 0", "Exit", "return 2"], ["break", "Break", "return 2"],
    ]);
    assert.ok(flow.steps.find(s => label(s.id) === "tick()")!.opens);
  }
});

test("Python loop else runs only on guard exit; infinite loops and unsupported forms stay distinct", () => {
  const result = parseOther(new Map([
    ["run.py", `def run(x):
    while x:
        if stop: break
        continue
    else: return 1
    return 2`],
    ["run.cpp", `void run() { while (true) { tick(); } unreachable(); }`],
    ["A.java", `class A { void run() { for (int i=0; i<4; i++) tick(); } }`],
  ]));
  const [py, cpp, java] = result.logic;
  assert.equal(py.edges.find(e => e.label === "Exit")!.to, py.steps.find(s => s.label === "return 1")!.id);
  assert.equal(py.edges.find(e => e.label === "Break")!.to, py.steps.find(s => s.label === "return 2")!.id);
  assert.deepEqual(cpp.steps.map(s => s.kind), ["entry", "decision", "action"]);
  assert.deepEqual(cpp.edges.map(e => e.label), [undefined, "Enter", "Repeat"]);
  assert.equal(java.steps[1].kind, "unknown");
  assert.match(result.diagnostics[0], /not expanded: for_statement/);
});

test("opaque breaks bypass Python loop else and retain possible exits in C++ and Java", () => {
  const result = parseOther(new Map([
    ["run.py", `def run():
    while True:
        try: break
        finally: cleanup()
    else: return 0
    return 42
def spin():
    while True:
        try:
            for item in items: break
        finally: cleanup()
    return 99`],
    ["run.cpp", `int run() { while (true) { try { break; } catch (...) {} } return 42; }`],
    ["A.java", `class A { int run() { while (true) { try { break; } finally { cleanup(); } } return 42; } }`],
  ]));
  const [py, spin, cpp, java] = result.logic;
  for (const flow of [py, cpp, java]) {
    const [, , opaque, after] = flow.steps;
    assert.equal(opaque.kind, "unknown");
    assert.match(after?.label ?? "", /^return 42;?$/);
    assert.deepEqual(flow.edges.filter(e => e.to === after.id).map(e => [e.from, e.label]),
      [[opaque.id, "Possible break"]]);
  }
  assert.ok(!spin.steps.some(s => s.kind === "result"));
});

test("resolve only unambiguous scoped helpers, including C++ out-of-class definitions", () => {
  const result = parseOther(new Map([
    ["counter.hpp", `namespace app::stats { struct Counter { int count(); int run(); }; }`],
    ["counter.cc", `int app::stats::Counter::run(){ return count(); }
      int app::stats::Counter::count(){ return 7; }`],
    ["local.cpp", `namespace data { static int count() { return 1; } }`],
    ["external.cpp", `namespace data { int run() { return count(); } }`],
    ["A.java", `package demo; class A { int run() { return B.count(); } }`],
    ["B.java", `package demo; class B { static int count() { return 1; } }`],
    ["C.java", `package demo; class C {
      int count() { return 1; } int count(int x) { return x; }
      int f() { return count(); } int g() { return obj.count(); }
    }`],
    ["helpers.py", `def count(): return 5
def run(count): return count()
def factory(count):
    def wrapped(): return count()
    return wrapped
def imported():
    from elsewhere import calculate as count
    return count()
def other(): return obj.count()`],
    ["main.py", `def main(): return count()`],
  ]));
  assert.deepEqual(result.diagnostics, []);
  const names = new Map(result.steps.map(s => [s.id, s.label]));
  assert.deepEqual(result.links.map(e => [names.get(e.from), names.get(e.to)]), [
    ["app::stats::Counter::run", "app::stats::Counter::count"], ["demo.A.run", "demo.B.count"],
  ]);
  assert.equal(result.steps[0].scope?.module, "app::stats");
  assert.deepEqual(result.steps[0].scope?.containers, ["Counter"]);
});

test("only direct decimal return values and simple comparison thresholds are editable", () => {
  const result = parseOther(new Map([
    ["limits.py", `def limit(x=6):
    password = "hidden"
    if token == 23: return -1
    if x > +2: return "4"
    if 1 < x < 3: return 1_000
    if x + 2 > 4: return foo(5)
    return 0
def secret(): return 77`],
    ["Limits.java", `class Limits { int limit(int x) {
      int a = 5; if (x < -3) return +7; if (x < 3L) return 0xA;
      if (x > 3 && x < 9) return 10 + 2; return 1;
    } }`],
    ["limits.cpp", `int limit(int x) {
      if (x < 2U) return -7; if (x <= 1.5) return 010;
      if (x > 1'000) return 1e3; return 2;
    }`],
  ]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields.map(f => f.value), ["0", "1", "2"]);
  assert.equal(result.steps.at(-1)?.scope?.module, "limits.cpp");
  assert.equal(result.steps.at(-2)?.scope?.module, "Limits.java");
  assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("C++ comparisons keep integer thresholds editable but not null pointer constants", () => {
  const result = parseOther(new Map([["capacity.cpp", `
    int f(int* p) { if (p == 0) return 1; return 2; }
    bool has(int values[]) { if (0 != values) return true; return false; }
    int (*lookup(int *p))(int p) { if (p == 0) return 0; return 0; }
    bool nested(int seats) {
      { int unused, *seats = nullptr; if (seats == 0) return false; }
      return true;
    }
    bool canSeatParty(int seats, int reserved) {
      if (seats < 1) return false;
      if (0 > reserved) return false;
      return true;
    }
  `]]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields.map(f => f.value), ["1", "2", "1", "0"]);
  const decisions = result.logic.flatMap(flow => flow.steps.filter(s => s.kind === "decision"));
  assert.deepEqual(decisions.map(s => s.fields.length), [0, 0, 0, 0, 1, 1]);
});

test("C++ return fields require a direct int or wider integer value declarator", () => {
  const result = parseOther(new Map([["returns.cpp", `
    int* missing() { return 0; }
    const int& alias() { return 1; }
    int&& moveRef() { return 2; }
    int (*callback())(int) { return 0; }
    auto trailing() -> int { return 3; }
    template<class T> int generic(T x) { return 4; }
    template<class T> struct Box { int value() { return 5; } };
    int inferred(auto x) { return 6; }
    short int narrow() { return 7; }
    long double real() { return 8; }
    bool flag() { return 0; }
    Count opaque() { return 9; }
    int direct(int *p) { return 10; }
    unsigned int positive() { return 11; }
    long wide() { return 12; }
    unsigned long long int widest() { return 13; }
  `]]));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.steps.length, 16);
  assert.deepEqual(result.fields.map(f => f.value), ["10", "11", "12", "13"]);
  assert.deepEqual(result.steps[0].fields, []);
  assert.equal(result.logic[0].steps.at(-1)?.label, "return 0;");
});

test("Java int/long and ordinary Python returns keep bounded integer fields", () => {
  const result = parseOther(new Map([
    ["Types.java", `class Types {
      byte small() { return 1; }
      short narrow() { return 2; }
      char letter() { return 3; }
      double real() { return 4; }
      Integer boxed() { return 5; }
      int[] array() { return 6; }
      int postfix()[] { return 7; }
      int count() { return 8; }
      long wide() { return 2147483647; }
    }`],
    ["values.py", `def untyped(): return 9
def typed() -> int: return 10
def flag() -> bool: return 0
def ambiguous() -> Value: return 11
def large(): return 2147483648`],
  ]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.fields.map(f => f.value), ["8", "2147483647", "9", "10"]);
  assert.ok(result.fields.every(f => f.integerOnly));
});

test("opt-in C++ recovery preserves clean sibling functions and source ranges without fields", () => {
  const code = `// 🧭
namespace api {
  int helper() { return 3; }
  int damaged() { return +; }
  int call(int value) { if (value > 4) return helper(); return 0; }
}`;
  const files = new Map([["partial.cpp", code], ["clean.cpp", "int ok() { return 7; }"]]);
  const strict = parseOther(files);
  assert.deepEqual(strict.steps.map(s => s.label), ["clean.cpp::ok"]);
  assert.match(strict.diagnostics[0], /partial.cpp:4: Syntax error .*file skipped/);
  const recovered = parseOther(files, true);
  assert.deepEqual(recovered.steps.map(s => s.label), ["api::helper", "api::call", "clean.cpp::ok"]);
  assert.deepEqual(recovered.fields, strict.fields);
  assert.equal(recovered.diagnostics.length, 1);
  assert.match(recovered.diagnostics[0], /partial.cpp:4: Syntax error .*read-only/);
  assert.doesNotMatch(recovered.diagnostics[0], /file skipped/);
  const [helper, caller] = recovered.steps;
  assert.equal(caller.source.line, 5);
  assert.equal(code.slice(caller.source.start, caller.source.end), code.split("\n")[4].trim());
  assert.ok(recovered.links.some(link => link.from === caller.id && link.to === helper.id));
  for (const step of [...recovered.steps, ...recovered.logic.flatMap(f => f.steps)]) {
    if (step.source.file === "partial.cpp") assert.deepEqual(step.fields, []);
  }
});

test("recovery excludes nested definitions inside damaged syntax and never relaxes Python or Java", () => {
  const recovered = parseOther(new Map([
    ["nested.cc", "int damaged() { int v = ; int accidental() { return 3; } } int ok() { return 5; }"],
    ["missing.hpp", "int incomplete() { return 1;"],
    ["broken.py", "def ok(): return 1\ndef broken():"],
    ["Broken.java", "class Broken { int ok() { return 1; }"],
  ]), true);
  assert.deepEqual(recovered.steps.map(s => s.label), ["nested.cc::ok"]);
  assert.deepEqual(recovered.fields, []);
  assert.equal(recovered.diagnostics.length, 4);
  for (const file of ["missing.hpp", "broken.py", "Broken.java"]) {
    assert.ok(recovered.diagnostics.some(d => d.startsWith(`${file}:`) && d.includes("file skipped")));
  }
});

test("malformed files are skipped independently and JS stays outside this parser", () => {
  const result = parseOther(new Map([
    ["broken.py", "def broken():"], ["broken.java", "class Broken { int run() { return 0; }"],
    ["broken.cpp", "int run( {"], ["ok.py", "def ok(): return 3"], ["ok.js", "function ok() {}"],
  ]));
  assert.deepEqual(result.steps.map(s => s.label), ["ok.ok"]);
  assert.equal(result.diagnostics.length, 3);
  for (const note of result.diagnostics) assert.match(note, /^broken\.\w+:1: Syntax error/);
});
