import assert from "node:assert/strict";
import test from "node:test";
import type { SymbolKind } from "../shared.js";
import { analyze } from "../server/analyze.js";

function index(sources: Record<string, string>) {
  const { semantic, flows } = analyze(new Map(Object.entries(sources)));
  assert.ok(semantic);
  const { symbols, references, sourceUnits, scopes } = semantic;
  for (const { name, reference: span } of references) {
    const unit = sourceUnits.find(u => u.id === span.sourceUnitId)!;
    assert.equal(sources[unit.path].slice(span.start, span.end), name);
  }
  function symbol(kind: SymbolKind, name: string) {
    const matches = symbols.filter(s => s.kind === kind && s.name === name);
    assert.equal(matches.length, 1, `Expected one ${kind} ${name}`);
    return matches[0];
  }
  function uses(id: string) {
    return references.filter(r => r.symbolId === id).map(r => [r.name, r.mode]);
  }
  return { symbol, uses, references, scopes, flows, modules: semantic.modules };
}

test("C# partial types share fields, but explicit and unqualified writes respect shadowing", () => {
  const code = `// 🛒
namespace App.Core;
partial class Counter {
  public int Add(int total) {
    int before = this.total;
    this.total += total;
    other.total++;
    return before;
  }
}`;
  const { symbol, uses, references, flows } = index({
    "Add.cs": code,
    "Data.cs": "namespace App.Core { partial class Counter { int total; public int Size { get; set; } } }",
  });
  assert.equal(symbol("class", "Counter").occurrences.length, 2);
  assert.equal(symbol("property", "Size").type?.sourceText, "int");
  const method = symbol("method", "Add");
  assert.equal(method.signature?.returnType?.sourceText, "int");
  assert.equal(method.signature?.parameters[0].symbolId, symbol("parameter", "total").id);
  const field = symbol("field", "total");
  assert.deepEqual(uses(field.id), [["this.total", "read"], ["this.total", "both"]]);
  assert.deepEqual(uses(symbol("parameter", "total").id), [["total", "read"]]);
  assert.ok(references.some(r => r.name === "other.total" && !r.symbolId));
  const step = flows.find(f => f.id === method.bodyWorkflowId)?.steps
    .find(s => s.writes?.some(w => w.symbolId === field.id));
  const read = step?.reads?.find(r => r.symbolId === field.id);
  assert.equal(read?.reference.start, code.indexOf("this.total +="));
  assert.equal(read?.reference.startLine, 6);
  assert.equal(read?.reference.endLine, 6);
});

test("C# contracts and data-only declarations retain their full source and types", () => {
  const code = `namespace Contracts;
public interface Reader { string Get(int id); int Size { get; } }
public record Entry(string Name);
public enum Color { Green, Red }
public struct Point { public int x, y; }`;
  const { symbol } = index({ "Contracts.cs": code });
  const get = symbol("method", "Get");
  assert.equal(get.occurrences[0].role, "declaration");
  assert.ok(get.bodyWorkflowId);
  assert.equal(symbol("parameter", "id").type?.sourceText, "int");
  assert.ok(symbol("property", "Size").bodyWorkflowId);
  assert.equal(symbol("property", "Name").type?.sourceText, "string");
  symbol("enumMember", "Red");
  for (const name of ["x", "y"]) {
    const { start, end } = symbol("field", name).occurrences[0].source;
    assert.equal(code.slice(start, end), "public int x, y;");
  }
});

test("Go groups types by package directory and resolves receiver fields and named parameters", () => {
  const { symbol, scopes, uses, references, modules } = index({
    "a/count.go": `package stats
func (c *Counter) Add(amount, extra int) int {
  old := c.total
  c.total += amount + extra
  other.total++
  return old
}
type Counter struct { total int }
type Reader interface { Read(n int) (int, error) }
`,
    "b/model.go": "package stats\ntype Config struct { Name string; *Base }\n",
  });
  assert.equal(modules.filter(m => m.kind === "package" && m.name === "stats").length, 2);
  assert.notEqual(symbol("struct", "Counter").scopeId, symbol("struct", "Config").scopeId);
  assert.equal(symbol("field", "Base").type?.sourceText, "*Base");
  const method = symbol("method", "Add");
  assert.equal(scopes.find(s => s.id === method.scopeId)?.ownerSymbolId, symbol("struct", "Counter").id);
  assert.deepEqual(method.signature?.parameters.map(p => p.symbolId),
    ["amount", "extra"].map(name => symbol("parameter", name).id));
  assert.equal(symbol("method", "Read").signature?.returnType?.sourceText, "(int, error)");
  assert.deepEqual(uses(symbol("field", "total").id), [["c.total", "read"], ["c.total", "both"]]);
  assert.ok(references.some(r => r.name === "other.total" && !r.symbolId));
  assert.deepEqual(uses(symbol("local", "old").id), [["old", "write"], ["old", "read"]]);
});

test("Go binds short initializer reads before shadowing and defers cross-file selections", () => {
  const { symbol, uses } = index({
    "methods.go": `package stats
func (c *Counter) Update(n int) {
  { n := n + 1; c.total += n }
  total++
}
`,
    "model.go": "package stats\ntype Counter struct { total int }\nvar total int\n",
  });
  assert.deepEqual(uses(symbol("parameter", "n").id), [["n", "read"]]);
  assert.deepEqual(uses(symbol("local", "n").id), [["n", "write"], ["n", "read"]]);
  assert.deepEqual(uses(symbol("field", "total").id), [["c.total", "both"]]);
  assert.deepEqual(uses(symbol("variable", "total").id), [["total", "both"]]);
});

test("Go receiver ownership is independent of file order and isolated by package directory", () => {
  const files: [string, string][] = [
    ["a/methods.go", "package stats\nfunc (c *Counter) Update() { c.total++ }\n"],
    ["a/model.go", "package stats\ntype Counter struct { total int }\n"],
    ["b/model.go", "package stats\ntype Counter struct { other int }\n"],
  ];
  const ids = [files, [...files].reverse()].map(entries => {
    const { symbol, scopes, uses } = index(Object.fromEntries(entries));
    const method = symbol("method", "Update");
    const total = symbol("field", "total");
    assert.equal(method.scopeId, total.scopeId);
    assert.notEqual(method.scopeId, symbol("field", "other").scopeId);
    const owner = scopes.find(s => s.id === method.scopeId)!;
    assert.equal(owner.kind, "struct");
    assert.ok(owner.ownerSymbolId);
    assert.equal(scopes.find(s => s.ownerSymbolId === method.id)?.parentScopeId, owner.id);
    assert.deepEqual(uses(total.id), [["c.total", "both"]]);
    return method.id;
  });
  assert.equal(ids[0], ids[1]);
});

test("Ruby nests modules and shares instance fields across methods, not method locals", () => {
  const { symbol, uses, modules } = index({ "count.rb": `module App
  module Stats
    class Counter
      attr_reader :label
      def initialize(value)
        @total = value
      end
      def add(delta)
        value = @total
        @total += delta
        puts self.label
        value
      end
    end
  end
end` });
  assert.ok(modules.some(m => m.name === "Stats" && m.parentId === modules.find(x => x.name === "App")?.id));
  assert.deepEqual(uses(symbol("property", "label").id), [["self.label", "read"]]);
  assert.equal(symbol("constructor", "initialize").signature?.parameters.length, 1);
  assert.deepEqual(uses(symbol("field", "@total").id), [["@total", "write"], ["@total", "read"], ["@total", "both"]]);
  assert.deepEqual(uses(symbol("parameter", "value").id), [["value", "read"]]);
  assert.deepEqual(uses(symbol("local", "value").id), [["value", "write"], ["value", "read"]]);
});

test("PHP class properties and promoted properties are distinct from same-named parameters", () => {
  const { symbol, uses, references } = index({ "count.php": `<?php
namespace App\\Stats;
class Counter {
  private int $total = 0;
  function __construct(private string $label) {}
  function add(int $total): int {
    $old = $this->total;
    $this->total += $total;
    $other->total = $old;
    return $old;
  }
}` });
  symbol("namespace", "App\\Stats");
  assert.equal(symbol("property", "$label").type?.sourceText, "string");
  assert.equal(symbol("method", "add").signature?.returnType?.sourceText, "int");
  assert.deepEqual(uses(symbol("property", "$total").id), [["$this->total", "read"], ["$this->total", "both"]]);
  assert.deepEqual(uses(symbol("parameter", "$total").id), [["$total", "read"]]);
  assert.ok(references.some(r => r.name === "$other->total" && !r.symbolId));
});

test("Bash keeps expansion spelling, local scope and compound assignments", () => {
  const { symbol, uses } = index({ "run.sh": `count=0
run() {
  local old="$count"
  count+=1
  local count=$count
  echo "$count"
  echo "$old" "\${old}"
}
` });
  assert.ok(symbol("function", "run").bodyWorkflowId);
  assert.deepEqual(uses(symbol("variable", "count").id),
    [["count", "write"], ["$count", "read"], ["count", "both"], ["$count", "read"]]);
  assert.deepEqual(uses(symbol("local", "count").id), [["count", "write"], ["$count", "read"]]);
  assert.deepEqual(uses(symbol("local", "old").id), [["old", "write"], ["$old", "read"], ["\${old}", "read"]]);
});
