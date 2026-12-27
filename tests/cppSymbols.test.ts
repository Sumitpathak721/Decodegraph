import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../server/analyze.js";
import type { SemanticIndex, SymbolKind } from "../shared.js";

function symbol(index: SemanticIndex, kind: SymbolKind, name: string) {
  const matches = index.symbols.filter(s => s.kind === kind && s.name === name);
  assert.equal(matches.length, 1, `${kind} ${name}`);
  return matches[0];
}

test("a C++ implementation and header own one method and bind its workflow in either order", () => {
  const header = `namespace shop { class Product { double memberPrice; public: double price(int n); }; }`;
  const source = `// 🛒\r\ndouble shop::Product::price(int n) {\r\n  int x = n; this->memberPrice += x; return memberPrice;\r\n}`;
  const files: [string, string][] = [["product.cpp", source], ["product.hpp", header]];
  for (const order of [files, [...files].reverse()]) {
    const result = analyze(new Map(order));
    assert.deepEqual(result.diagnostics, []);
    const index = result.semantic!;
    const ns = symbol(index, "namespace", "shop"), product = symbol(index, "class", "Product");
    const price = symbol(index, "method", "price"), field = symbol(index, "field", "memberPrice");
    const param = symbol(index, "parameter", "n"), local = symbol(index, "local", "x");
    const owner = (scopeId: string) => index.scopes.find(s => s.id === scopeId)?.ownerSymbolId;
    assert.equal(owner(product.scopeId), ns.id);
    assert.equal(owner(price.scopeId), product.id);
    assert.equal(field.scopeId, price.scopeId);
    assert.equal(owner(param.scopeId), price.id);
    assert.equal(field.type?.sourceText, "double");
    assert.equal(price.signature?.returnType?.normalized, "number");
    assert.deepEqual(price.signature?.parameters, [{ symbolId: param.id }]);
    assert.deepEqual(price.occurrences.map(o => o.role).sort(), ["declaration", "definition"]);
    const definition = price.occurrences.find(o => o.role === "definition")!.source;
    assert.equal(definition.startLine, 2);
    assert.equal(source.slice(definition.start, definition.end), source.slice(source.indexOf("double")));
    const flow = result.flows.find(f => f.id === price.bodyWorkflowId)!;
    assert.equal(flow.ownerSymbolId, price.id);
    const [, init, compound, ret] = flow.steps;
    assert.deepEqual(init.reads?.map(r => r.symbolId), [param.id]);
    assert.deepEqual(init.writes?.map(r => r.symbolId), [local.id]);
    assert.deepEqual(compound.reads?.map(r => r.symbolId), [field.id, local.id]);
    assert.deepEqual(compound.writes?.map(r => r.symbolId), [field.id]);
    assert.equal(compound.writes?.[0].name, "this->memberPrice");
    assert.equal(compound.writes?.[0].reference.start, source.indexOf("this->memberPrice"));
    assert.deepEqual(ret.reads?.map(r => r.symbolId), [field.id]);
    for (const r of index.references) assert.equal(source.slice(r.reference.start, r.reference.end), r.name);
  }
});

test("overloads use types and method qualifiers, not defaults or prototype parameter names", () => {
  const result = analyze(new Map([
    ["api.hpp", `namespace store::v1 { struct Counter {
      int count; static int total; Counter(int); int get(int amount = 1) const; int get(int); int get(double);
    }; }`],
    ["api.cpp", `namespace store::v1 {
      int Counter::total = 0;
      Counter::Counter(int count) : count(count) {}
      int Counter::get(int n) const { return count + n; }
      int Counter::get(int n) { return count += n; }
      int Counter::get(double n) { return count; }
    }`],
  ]));
  assert.deepEqual(result.diagnostics, []);
  const index = result.semantic!;
  const overloads = index.symbols.filter(s => s.kind === "method" && s.name === "get");
  assert.equal(overloads.length, 3);
  assert.equal(new Set(overloads.map(s => s.bodyWorkflowId)).size, 3);
  for (const method of overloads) {
    assert.equal(method.occurrences.length, 2);
    const parameter = index.symbols.find(s => s.id === method.signature?.parameters[0].symbolId)!;
    assert.equal(parameter.name, "n");
    assert.equal(parameter.occurrences.length, 2);
  }
  assert.equal(symbol(index, "field", "total").occurrences.length, 2);
  const ctor = symbol(index, "constructor", "Counter");
  assert.equal(ctor.occurrences.length, 2);
  assert.deepEqual(index.references.filter(r => r.workflowId === ctor.bodyWorkflowId).map(r => [r.mode, r.symbolId]), [
    ["write", symbol(index, "field", "count").id], ["read", ctor.signature!.parameters[0].symbolId],
  ]);
});

test("C++ block and lambda bindings shadow bare fields but never explicit this accesses", () => {
  const index = analyze(new Map([["items.cpp", `struct Item {
    int cost;
    int run(Item& other) {
      cost = 1;
      { ++cost; int cost = 0; cost++; this->cost -= cost; other.cost = cost; }
      auto adjust = [this, offset = cost](int cost) -> int { return this->cost + cost + offset; };
      return cost;
    }
  };`]])).semantic!;
  const field = symbol(index, "field", "cost"), local = symbol(index, "local", "cost");
  const param = symbol(index, "parameter", "cost"), lambda = index.symbols.find(s => s.kind === "lambda")!;
  assert.equal(lambda.signature?.returnType?.sourceText, "int");
  assert.equal(lambda.signature?.parameters[0].symbolId, param.id);
  assert.deepEqual(index.references.filter(r => ["cost", "this->cost", "other.cost"].includes(r.name)).map(r => [r.mode, r.symbolId]), [
    ["write", field.id], ["both", field.id], ["write", local.id], ["both", local.id],
    ["both", field.id], ["read", local.id], ["write", undefined], ["read", local.id],
    ["read", field.id], ["read", field.id], ["read", param.id], ["read", field.id],
  ]);
});

test("C records and aliases survive without workflows and function pointers remain fields", () => {
  const result = analyze(new Map([["types.h", `
    typedef struct { int left, right; void (*callback)(int); } Pair;
    union Value { int i; float f; };
    enum Mode { Off, On };
    typedef unsigned long Size;
    int *lookup(const int *key);
  `]]));
  const index = result.semantic!;
  assert.equal(index.sourceUnits[0].coverage, "syntax");
  const pair = symbol(index, "struct", "Pair");
  const scope = index.scopes.find(s => s.ownerSymbolId === pair.id)!;
  assert.deepEqual(index.symbols.filter(s => s.scopeId === scope.id && s.kind === "field").map(s => s.name),
    ["left", "right", "callback"]);
  assert.equal(symbol(index, "field", "callback").type?.sourceText, "void (*)(int)");
  assert.equal(symbol(index, "function", "lookup").signature?.returnType?.sourceText, "int *");
  assert.equal(symbol(index, "type", "Size").type?.sourceText, "unsigned long");
  assert.ok(symbol(index, "union", "Value"));
  assert.ok(symbol(index, "enumMember", "On"));
  assert.ok(!index.symbols.some(s => s.bodyWorkflowId));
});

test("C prototypes merge by signature while file-local state stays private", () => {
  const result = analyze(new Map([
    ["counter.h", `int add(int);`],
    ["counter.c", `static int counter; int add(const int n) { return counter += n; }`],
    ["unrelated.c", `int read(void) { return counter; }`],
  ]));
  const index = result.semantic!;
  const add = symbol(index, "function", "add");
  assert.equal(add.occurrences.length, 2);
  assert.deepEqual(add.signature?.parameters, [{ symbolId: symbol(index, "parameter", "n").id }]);
  assert.deepEqual(symbol(index, "function", "read").signature?.parameters, []);
  assert.deepEqual(index.references.filter(r => r.name === "counter").map(r => r.symbolId),
    [symbol(index, "variable", "counter").id, undefined]);
});

test("primary template methods match dependent qualifiers without guessing a specialization", () => {
  const index = analyze(new Map([["box.hpp", `
    template<class T> struct Box { T value; T get(const T&) const; };
    template<class T> T Box<T>::get(T const& fallback) const { return value; }
    template<> int Box<int>::get(const int& fallback) const { return fallback; }
  `]])).semantic!;
  const method = symbol(index, "method", "get");
  assert.equal(method.occurrences.length, 2);
  assert.equal(index.references.find(r => r.name === "value")?.symbolId, symbol(index, "field", "value").id);
  assert.notEqual(symbol(index, "function", "Box<int>::get").bodyWorkflowId, method.bodyWorkflowId);
});

test("duplicate definitions in separate targets keep their own parameters and statement references", () => {
  const { semantic, flows } = analyze(new Map([
    ["a/main.cpp", "int run(int a) { return a; }"],
    ["b/main.cpp", "int run(int b) { return b; }"],
  ]));
  const functions = semantic!.symbols.filter(s => s.kind === "function");
  assert.equal(functions.length, 2);
  for (const fn of functions) {
    const flow = flows.find(f => f.id === fn.bodyWorkflowId)!;
    assert.equal(flow.ownerSymbolId, fn.id);
    assert.deepEqual(flow.steps[1].reads?.map(r => r.symbolId), [fn.signature!.parameters[0].symbolId]);
    assert.equal(flow.steps[1].reads?.[0].reference.sourceUnitId, fn.occurrences[0].source.sourceUnitId);
  }
});

test("out-of-line definitions use the unique local class when another target repeats its name", () => {
  const text = "struct Foo { static int value; int run(); }; int Foo::run() { return Foo::value; }";
  const index = analyze(new Map([["a.cpp", text], ["b.cpp", text]])).semantic!;
  const methods = index.symbols.filter(s => s.kind === "method");
  assert.equal(methods.length, 2);
  assert.notEqual(methods[0].scopeId, methods[1].scopeId);
  for (const method of methods) {
    assert.equal(method.occurrences.length, 2);
    const ref = index.references.find(r => r.workflowId === method.bodyWorkflowId)!;
    const field = index.symbols.find(s => s.id === ref.symbolId)!;
    assert.equal(field.scopeId, method.scopeId);
    assert.equal(field.occurrences[0].source.sourceUnitId, ref.reference.sourceUnitId);
  }
});

test("compatible C++ forward declarations share a scope and preserve qualified spelling", () => {
  const index = analyze(new Map([["a.cpp", `class Foo; struct Foo { static int value; int get(); };
    int Foo::get() { return Foo::value; }`]])).semantic!;
  assert.equal(symbol(index, "struct", "Foo").occurrences.length, 2);
  const ref = index.references.find(r => r.name === "Foo::value")!;
  assert.equal(ref.symbolId, symbol(index, "field", "value").id);
  assert.equal(ref.workflowId, symbol(index, "method", "get").bodyWorkflowId);
});

test("C++ preserves indirection order, per-layer const, reference kinds and nested template pointers", () => {
  const index = analyze(new Map([["product.hpp", `struct Product {
    const double * const *ptr;
    int *items[4];
    int (* const buffer)[3][4];
    void (*fn)(int);
    std::vector<int*> &load(int &&v);
  };`]])).semantic!;
  const field = (name: string) => symbol(index, "field", name).type!;
  const outer = field("ptr");
  assert.equal(outer.normalized, "pointer");
  assert.equal(outer.qualifiers, undefined);
  const inner = outer.arguments![0];
  assert.equal(inner.normalized, "pointer");
  assert.deepEqual(inner.qualifiers, ["const"]);
  assert.deepEqual(inner.arguments, [{ sourceText: "const double", normalized: "number", qualifiers: ["const"] }]);
  assert.equal(field("items").extent, 4);
  assert.equal(field("items").arguments![0].normalized, "pointer");
  assert.equal(field("buffer").normalized, "pointer");
  assert.deepEqual(field("buffer").qualifiers, ["const"]);
  assert.equal(field("buffer").arguments![0].extent, 3);
  assert.equal(field("buffer").arguments![0].arguments![0].extent, 4);
  assert.equal(field("fn").arguments![0].normalized, "function");
  const result = symbol(index, "method", "load").signature!.returnType!;
  assert.equal(result.referenceKind, "lvalue");
  assert.equal(result.arguments![0].name, "std::vector");
  assert.equal(result.arguments![0].arguments![0].normalized, "pointer");
  assert.equal(symbol(index, "parameter", "v").type!.referenceKind, "rvalue");
});

test("one source unit can be a declared member of several build targets", () => {
  const { semantic } = analyze(new Map([
    ["CMakeLists.txt", "add_library(core src/core.cpp)\nadd_executable(demo src/core.cpp missing.cpp)"],
    ["app.vcxproj", `<Project><ItemGroup><ClCompile Include="src\\core.cpp"/></ItemGroup></Project>`],
    ["src/core.cpp", "int run() { return 1; }"],
  ]));
  const core = semantic!.sourceUnits.find(u => u.path === "src/core.cpp")!;
  const targets = semantic!.modules.filter(m => m.kind === "target" && m.sourceUnitIds.includes(core.id));
  assert.deepEqual(targets.map(m => m.name).sort(), ["app.vcxproj", "core", "demo"]);
  assert.ok(targets.every(m => m.sourceUnitIds.length === 2));
});
