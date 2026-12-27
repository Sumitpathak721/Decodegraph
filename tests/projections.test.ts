import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../server/analyze.js";
import { markChanges } from "../src/changes.js";
import { applyDiagram } from "../src/diagram.js";
import type { Files, Flow } from "../shared.js";

function calls(flow: Flow) {
  const names = new Map(flow.steps.map(s => [s.id, s.label]));
  return flow.edges.map(e => [names.get(e.from), names.get(e.to), e.label]);
}

test("one component graph and ordered user flows cover a mixed application", () => {
  const files: Files = new Map([
    ["ui/Booking.tsx", `const submit = () => fetch("/book");
      export const Booking = () => <form onSubmit={submit} />;`],
    ["server.js", `app.get("/book", () => true); app.get("/health", () => 1);`],
    ["shop/service.py", `def main(): return price()
def price(): return 5`],
    ["App.java", `package shop.api; class App {
      public static void main(String[] args) { Price.compute(); }
    }`],
    ["Price.java", `package shop.api; class Price { static int compute() { return 3; } }`],
    ["main.cpp", `int main() { return cart::run(); }`],
    ["cart.cpp", `namespace cart { int run() { return cost(); } }`],
    ["cost.cpp", `namespace cart { int cost() { return 4; } }`],
    ["batch.ts", `function run() { return load(); } function load() { return 2; }`],
  ]);
  const { flows, diagnostics } = analyze(files);
  assert.deepEqual(diagnostics, []);
  const journeys = flows.filter(f => f.kind === "journey");
  assert.equal(journeys[0].name, "User Flow Diagram · <form> onSubmit");
  assert.deepEqual(journeys.map(f => f.steps.map(s => s.label)), [
    ["<form> onSubmit", "submit", "GET /book", "app.get callback"],
    ["shop.service.main", "shop.service.price"],
    ["shop.api.App.main", "shop.api.Price.compute"],
    ["main.cpp::main", "cart::run", "cart::cost"],
    ["GET /health", "app.get callback"],
    ["run", "load"],
  ]);
  const graph = flows.find(f => f.id === "architecture")!;
  assert.equal(graph.name, "Component Diagram");
  const components = flows.filter(f => f.id.startsWith("component:"));
  assert.equal(components.length, 7);
  assert.equal(graph.steps.length, components.length);
  assert.equal(components.find(f => f.id === "component:ui/Booking.tsx")?.name, "Booking Diagram");
  assert.ok(components.some(f => f.name === "shop.service Diagram"));
  assert.deepEqual(new Set(components.map(f => f.scope?.language)),
    new Set(["javascript", "typescript", "python", "java", "cpp"]));
  for (const node of graph.steps) {
    const component = components.find(f => f.id === node.opens)!;
    assert.deepEqual(node.scope, component.scope);
    assert.deepEqual(node.scope?.containers, []);
    assert.deepEqual(node.scope?.wrappers, []);
    assert.equal(component.name, `${node.label} Diagram`);
  }
  assert.deepEqual(graph.edges.map(e => [e.from, e.to, e.label]), [
    ["ui/Booking.tsx", "server.js", "GET /book"],
    [graph.steps.find(s => s.scope?.module === "main.cpp")!.id,
      graph.steps.find(s => s.scope?.module === "cart")!.id, "calls"],
  ]);
  for (const module of ["shop.api", "cart"]) {
    const summary = graph.steps.find(s => s.scope?.module === module)!;
    const component = components.find(f => f.id === summary.opens)!;
    assert.ok("members" in summary);
    assert.deepEqual(summary.members, component.steps.map(s => s.source));
    assert.deepEqual(summary.source, component.steps[0].source);
    assert.deepEqual(summary.fields, []);
    assert.ok(component.steps[1].fields.length);
    assert.equal(component.edges.length, 1);
    assert.equal(component.edges[0].to, component.steps[1].id);
  }
  const ids = new Set(flows.map(f => f.id));
  assert.equal(ids.size, flows.length);
  for (const flow of flows) {
    const nodes = new Set(flow.steps.map(s => s.id));
    assert.equal(nodes.size, flow.steps.length);
    for (const node of flow.steps) if (node.opens) assert.ok(ids.has(node.opens));
    for (const edge of flow.edges) assert.ok(nodes.has(edge.from) && nodes.has(edge.to));
  }
});

test("shared names stay distinct across languages, paths and namespaces within a file", () => {
  const files: Files = new Map([
    ["shop/service.py", "def compute(): return 5"],
    ["Price.java", "package shop.service; class Price { int compute() { return 1; } }"],
    ["a/View.ts", "export function show() {}"],
    ["b/View.ts", "export function show() {}"],
    ["jobs.cpp", `namespace first { int run() { second::save(); return second::save(); } }
      namespace second { int save() { return 9; } }`],
  ]);
  const { flows } = analyze(files);
  const components = flows.filter(f => f.id.startsWith("component:"));
  assert.equal(components.length, 6);
  assert.equal(new Set(components.map(f => f.name)).size, 6);
  const ids = components.map(f => f.id).sort();
  assert.equal(new Set(ids).size, 6);
  const reversed = analyze(new Map([...files].reverse()));
  assert.deepEqual(reversed.flows.filter(f => f.id.startsWith("component:")).map(f => f.id).sort(), ids);
  const graph = flows.find(f => f.kind === "architecture")!;
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].from, graph.steps.find(s => s.label === "first")!.id);
  assert.equal(graph.edges[0].to, graph.steps.find(s => s.label === "second")!.id);
  assert.equal(components.find(f => f.scope?.module === "first")?.edges.length, 2);
});

test("package → class → method retains call targets, editable spans and original logic", () => {
  const { flows, fields } = analyze(new Map([
    ["App.java", `package shop; class App {
      public static void main(String[] args) { run(); }
      static int run() { Price.compute(); return Price.compute(); }
    }`],
    ["Price.java", "package shop; class Price { static int compute() { return 42; } }"],
  ]));
  const open = (id?: string) => flows.find(f => f.id === id)!;
  const pkg = open(open("architecture").steps[0].opens);
  assert.deepEqual(pkg.steps.map(s => s.label), ["App", "Price"]);
  assert.deepEqual(calls(pkg), [["App", "Price", "calls"]]);
  const [app, price] = pkg.steps;
  for (const node of [app, price]) {
    assert.match(node.opens!, /^class:/);
    const detail = open(node.opens);
    assert.equal(detail.kind, "component");
    assert.deepEqual(detail.scope, node.scope);
    assert.deepEqual(node.scope?.containers, [node.label]);
    for (const method of detail.steps) assert.equal(open(method.opens).kind, "logic");
  }
  const detail = open(app.opens);
  assert.deepEqual(calls(detail), [
    ["shop.App.main", "shop.App.run", "calls"],
    ["shop.App.run", "shop.Price.compute", "calls"],
    ["shop.App.run", "shop.Price.compute", "calls"],
  ]);
  const compute = open(price.opens).steps[0];
  assert.deepEqual(detail.steps[2], compute);
  assert.deepEqual(app.fields, []);
  assert.deepEqual(price.fields, [fields[0].id]);
  assert.deepEqual(compute.fields, price.fields);
  assert.deepEqual(open(compute.opens).steps.at(-1)?.fields, compute.fields);
  assert.equal(fields[0].file, price.source.file);
});

test("C++ namespaced methods span files, with main and free calls still visible", () => {
  const files = new Map([
    ["counter.hpp", "namespace stats { struct Counter { static int run(); static int count() { return 7; } }; }"],
    ["counter.cc", "int stats::Counter::run() { return count(); }"],
    ["main.cpp", "int main() { return stats::Counter::run(); }"],
  ]);
  const { flows, fields } = analyze(files);
  const graph = flows.find(f => f.id === "architecture")!;
  assert.deepEqual(calls(graph), [["main", "stats", "calls"]]);
  const stats = flows.find(f => f.id === graph.steps.find(s => s.label === "stats")!.opens)!;
  const [counter] = stats.steps;
  assert.equal(stats.steps.length, 1);
  assert.equal(counter.label, "Counter");
  assert.deepEqual(counter.members?.map(m => m.file), ["counter.hpp", "counter.cc"]);
  assert.deepEqual(counter.fields, []);
  const methods = flows.find(f => f.id === counter.opens)!;
  assert.deepEqual(calls(methods), [["stats::Counter::run", "stats::Counter::count", "calls"]]);
  assert.deepEqual(methods.steps[0].fields, [fields[0].id]);
  const main = flows.find(f => f.id === "component:main.cpp")!;
  assert.deepEqual(calls(main), [["main.cpp::main", "Counter", "calls"]]);
  assert.match(main.steps[0].opens!, /^logic:/);
  assert.equal(main.steps[1].opens, counter.opens);
});

test("JS/TS group class members, not namespaces, object methods or nested functions", () => {
  const files = new Map([
    ["a.ts", `namespace N { export function helper() { return 1; }
      export class Store { read() { return this.value(); } value() { return 2; } }
    }
    function main() { function nested() { return N.helper(); } return nested(); }
    const obj = { run() { return 3; } };`],
    ["b.js", `class Store { run() { return this.read(); } read() { return 4; } }`],
  ]);
  const { flows } = analyze(files);
  const classes = flows.filter(f => f.id.startsWith("class:"));
  assert.equal(classes.length, 2);
  const ts = flows.find(f => f.id === "component:a.ts")!;
  assert.deepEqual(ts.steps.map(s => s.label), ["helper", "N.Store", "main", "nested", "run"]);
  assert.deepEqual(calls(classes.find(f => f.id === ts.steps[1].opens)!), [["read", "value", "calls"]]);
  assert.deepEqual(calls(classes.find(f => f.scope?.language === "javascript")!), [["run", "read", "calls"]]);
  assert.ok(ts.steps.filter(s => s.label !== "N.Store").every(s => s.opens?.startsWith("logic:")));
});

test("Python closures and C# local functions are not classes; scoped class IDs survive reordering", () => {
  const files = new Map([
    ["shop.py", `class Store:
    @trace
    def run(self): return self.read()
    def read(self): return 1
def main():
    def local(): return 2
    return local()`],
    ["Store.cs", "namespace shop { class Store { int Run() { int Local() => 2; return Local(); } } }"],
    ["demo/Store.go", "package shop\ntype Store struct{}\nfunc (s Store) Run() {}\n"],
    ["other/Store.go", "package shop\ntype Store struct{}\nfunc (s Store) Run() {}\n"],
  ]);
  const { flows } = analyze(files);
  const ids = (items: Flow[]) => items.filter(f => f.id.startsWith("class:")).map(f => f.id).sort();
  assert.equal(ids(flows).length, 4);
  assert.equal(new Set(ids(flows)).size, 4);
  assert.deepEqual(ids(flows), ids(analyze(new Map([...files].reverse())).flows));
  const python = flows.find(f => f.id.startsWith("component:") && f.scope?.language === "python")!;
  assert.deepEqual(python.steps.map(s => s.label), ["Store", "shop.main", "shop.main.local"]);
  const store = flows.find(f => f.id === python.steps[0].opens)!;
  assert.deepEqual(store.scope?.wrappers, []);
  assert.deepEqual(store.steps[0].scope?.wrappers, ["trace"]);
  assert.deepEqual(calls(store), [["shop.Store.run", "shop.Store.read", "calls"]]);
});

test("repeat event labels keep distinct diagrams and stable names after a literal edit", () => {
  function events(value: number) {
    const files = new Map([["ui.tsx", `const save = () => ${value};
      const view = <><button onClick={save} /><button onClick={save} /></>;`]]);
    return analyze(files).flows.filter(f => f.kind === "journey").map(f => [f.id, f.name]);
  }
  const journeys = events(1);
  assert.equal(journeys.length, 2);
  assert.notEqual(journeys[0][0], journeys[1][0]);
  assert.notEqual(journeys[0][1], journeys[1][1]);
  assert.deepEqual(journeys, events(1234));
});

test("isolated declarations and rootless cycles do not invent user entries", () => {
  for (const code of ["function idle() {}", "function a() { b(); } function b() { a(); }"]) {
    const { flows } = analyze(new Map([["helpers.js", code]]));
    assert.ok(!flows.some(f => f.kind === "journey"));
    assert.ok(flows.some(f => f.kind === "component"));
  }
});

test("class compartments retain real member IDs and exact calls without changing traces or edits", () => {
  const source = `class Cart {
    private total: number = 5;
    constructor(public name: string) {}
    add(amount: number): number { this.total += amount; return this.read(); }
    read(): number { const local = 2; return cost(this.total) + local; }
    clear(): void { this.total = 0; }
  }
  function cost(value: number) { return value; }`;
  const { flows, semantic, fields } = analyze(new Map([["cart.ts", source]]));
  const flow = flows.find(f => f.id.startsWith("class:"))!;
  const { name, kind, members } = flow.classDiagram!;
  assert.equal(name, "Cart");
  assert.equal(kind, "class");
  assert.deepEqual(members.filter(m => m.kind === "attribute").map(m => m.signature), ["total: number", "name: string"]);
  assert.deepEqual(members.filter(m => m.kind === "method").map(m => m.signature), [
    "constructor(name: string)", "add(amount: number): number", "read(): number", "clear(): void",
  ]);
  assert.equal(flow.ownedCount, 6);
  assert.deepEqual(flow.steps.slice(0, flow.ownedCount).map(s => s.id), members.map(m => m.id));
  assert.equal(new Set(flow.steps.map(s => s.id)).size, flow.steps.length);
  assert.deepEqual(flow.steps.slice(flow.ownedCount).map(s => s.label), ["cost"]);
  assert.deepEqual(calls(flow), [["add", "read", "calls"], ["read", "cost", "calls"]]);
  const total = flow.steps.find(s => s.label === "total")!;
  const field = semantic!.symbols.find(s => s.kind === "field" && s.name === "total")!;
  assert.equal(total.symbolId, field.id);
  assert.deepEqual(total.span, field.occurrences[0].source);
  assert.equal(source.slice(total.source.start, total.source.end), "private total: number = 5;");
  assert.equal(total.source.line, 2);
  assert.ok(semantic!.references.some(r => r.symbolId === total.symbolId && r.mode === "both"));
  assert.deepEqual(total.fields, []);
  assert.ok(!total.opens);
  assert.ok(!flows.some(f => f !== flow && f.steps.some(s => s.id === total.id)));
  const read = flow.steps.find(s => s.label === "read")!;
  assert.equal(flows.find(f => f.id === read.opens)?.ownerSymbolId, read.symbolId);
  assert.equal(fields.find(f => f.id === read.fields[0])?.value, "2");
  const edited = applyDiagram(flow, [{ type: "remove", target: "node", id: total.id }]);
  assert.ok(!edited.classDiagram!.members.some(m => m.id === edited.steps.at(-1)!.id));
  assert.deepEqual(edited.edges, flow.edges);
  const changed = markChanges([], flows, { base: "git:test", sections: [], files: [["cart.ts",
    [[total.source.start, total.source.end, "modified"]]]] });
  assert.equal(changed.find(f => f.id === flow.id)?.steps.find(s => s.id === total.id)?.change, "modified");
  assert.equal(changed.find(f => f.id === "component:cart.ts")?.steps.find(s => s.opens === flow.id)?.change, "modified");
});

test("C++ class diagrams resolve header attributes and declarations once beside out-of-line bodies", () => {
  const result = analyze(new Map([
    ["store.cpp", `double shop::Store::get(int n) { return n * price; }`],
    ["store.hpp", `namespace shop { struct Store { double price; double get(int n); void clear(); }; }`],
  ]));
  const flow = result.flows.find(f => f.id.startsWith("class:"))!;
  assert.equal(flow.classDiagram?.kind, "struct");
  assert.deepEqual(flow.classDiagram?.members.map(m => m.signature), ["get(n: int): double", "price: double", "clear(): void"]);
  assert.deepEqual(flow.steps.map(s => s.source.file), ["store.cpp", "store.hpp", "store.hpp"]);
  assert.deepEqual(flow.edges, []);
  assert.equal(flow.ownedCount, 3);
  assert.ok(flow.steps[0].opens);
  assert.ok(!flow.steps[2].opens);
});
