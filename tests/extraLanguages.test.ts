import assert from "node:assert/strict";
import test from "node:test";
import type { Parsed } from "../shared.js";
import { extraLanguage, parseExtra } from "../server/extraLanguages.js";

function calls(parsed: Parsed) {
  const labels = new Map(parsed.steps.map(step => [step.id, step.label]));
  return parsed.links.map(edge => [labels.get(edge.from), labels.get(edge.to)]);
}

test("matches supported suffixes only", () => {
  for (const [extension, language] of Object.entries({
    cs: "csharp", csx: "csharp", rb: "ruby", php: "php", go: "go", sh: "bash", bash: "bash",
  })) assert.equal(extraLanguage(`src/foo.${extension.toUpperCase()}`), language);
  for (const file of ["cs", "cmd.exe", "x.csproj", "a.sh.old", "a.go/b", "x.phps", "a.ps1", "csh"]) {
    assert.equal(extraLanguage(file), undefined);
  }
});

const examples = [
  {
    file: "Store.cs", module: "Shop.Core",
    code: `// 🛒
namespace Shop.Core;
class Store {
  int run(bool x) { if (x) return this.helper(); else return 2; unreachable(); }
  int helper() => 1;
}`,
  },
  {
    file: "store.rb", module: "Shop",
    code: `# 🛒
module Shop
  class Store
    def run(x)
      if x
        return helper
      else
        return 2
      end
      unreachable()
    end
    def helper; 1; end
  end
end`,
  },
  {
    file: "store.php", module: "Shop\\Core",
    code: `<?php // 🛒
namespace Shop\\Core;
class Store {
  function run($x) { if ($x) return $this->helper(); else return 2; unreachable(); }
  function helper() { return 1; }
}`,
  },
  {
    file: "store.go", module: "shop",
    code: `// 🛒
package shop
type Store struct{}
func (s *Store) run(x bool) int { if x { return s.helper() } else { return 2 }; unreachable() }
func (s Store) helper() int { return 1 }
`,
  },
];

for (const { file, module, code } of examples) {
  test(`${file}: qualified methods, terminal paths, local navigation and UTF-16 spans`, () => {
    const result = parseExtra(new Map([[file, code]]));
    assert.deepEqual(result.diagnostics, []);
    const [run, helper] = result.steps;
    assert.deepEqual(run.scope, { language: extraLanguage(file), module, containers: ["Store"], wrappers: [] });
    assert.deepEqual(calls(result), [[run.label, helper.label]]);
    const [flow] = result.logic;
    assert.equal(flow.id, run.opens);
    assert.deepEqual(flow.steps.map(step => step.kind), ["entry", "decision", "result", "result"]);
    assert.deepEqual(flow.edges.map(edge => edge.label), [undefined, "Yes", "No"]);
    assert.equal(flow.steps[2].opens, helper.opens);
    assert.match(code.slice(flow.steps[2].source.start, flow.steps[2].source.end), /^return .*helper/);
    assert.deepEqual(result.fields, []);
    for (const step of [...result.steps, ...result.logic.flatMap(flow => flow.steps)]) {
      const { start, end, line } = step.source;
      assert.ok(start < end && end <= code.length);
      assert.equal(line, code.slice(0, start).split("\n").length);
      assert.deepEqual(step.fields, []);
    }
  });
}

test("C# contracts retain signatures and overloads do not guess a target", () => {
  const api = "namespace Rpc { public interface IStore { [OperationContract] Task<int> Save(string name); } }";
  const result = parseExtra(new Map([
    ["api.cs", api],
    ["main.cs", `namespace Rpc; class Program { static void Main() { Worker.Run(); Local(); }
      void Local() {} void Local(int x) {} }`],
    ["worker.cs", "namespace Rpc; class Worker { public static void Run() {} }"],
    ["other.cs", "namespace Other; class Worker { public static void Run() {} }"],
  ]));
  assert.deepEqual(result.diagnostics, []);
  const [contract] = result.steps;
  assert.equal(contract.label, "Rpc.IStore.Save");
  const signature = result.logic.find(f => f.id === contract.opens)!;
  assert.deepEqual(signature.steps.map(step => step.kind), ["entry", "result"]);
  assert.match(signature.steps[1].label, /Interface method signature/);
  assert.equal(api.slice(contract.source.start, contract.source.end), "[OperationContract] Task<int> Save(string name);");
  assert.deepEqual(result.entries.map(step => step.label), ["Rpc.Program.Main"]);
  assert.deepEqual(calls(result), [["Rpc.Program.Main", "Rpc.Worker.Run"]]);
});

test("C# interface methods and properties open read-only signatures without arguments or attribute values", () => {
  const code = `// 🛒
    namespace Drawing;
    public interface IDocument {
      [OperationContract(Name="not-for-display")]
      bool saveAsDwg(string password = "never-show");
      int[] Pages { get; set; }
      string Title { get; }
    }
    class Document { public int Count { get; set; } }`;
  const result = parseExtra(new Map([["Document.cs", code]]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.steps.map(s => s.label), ["Drawing.IDocument.saveAsDwg", "Drawing.IDocument.Pages", "Drawing.IDocument.Title"]);
  assert.deepEqual(result.logic.map(f => f.steps.at(-1)!.label), [
    "Interface method signature · bool", "Interface property signature · int[] · get, set",
    "Interface property signature · string · get",
  ]);
  for (const step of result.steps) {
    const flow = result.logic.find(f => f.id === step.opens)!;
    assert.equal(flow.edges.length, 1);
    for (const item of flow.steps) {
      assert.deepEqual(item.source, step.source);
      assert.deepEqual(item.fields, []);
    }
  }
  const { start, end } = result.steps[1].source;
  assert.equal(code.slice(start, end), "int[] Pages { get; set; }");
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.links, []);
  assert.deepEqual(result.fields, []);
  assert.doesNotMatch(JSON.stringify(result), /password|not-for-display|never-show/);
});

test("C# syntax recovery keeps only signatures from intact interfaces", () => {
  const code = `namespace App {
    interface Broken { void Fail( ; void AlsoSkip(); }
    class App { static void Main() { DoSomething(); } }
    interface Good { void Save(); bool Ready { get; } void Default() { DoSomething(); } }
  }`;
  const result = parseExtra(new Map([["Contracts.cs", code]]));
  assert.match(result.diagnostics[0], /Syntax error.*only clean interface signatures recovered/);
  assert.deepEqual(result.steps.map(s => s.label), ["App.Good.Save", "App.Good.Ready"]);
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.links, []);
});

test("C# block locals are visible only in their own lexical block, including nested calls", () => {
  const code = `class C {
    void Run() {
      if (ok) { Local(); void Local() { Outer(); } }
      else { void Local() {} Local(); }
      Local();
      void Outer() {}
    }
    void Run(int x) { Outer(); }
  }`;
  const result = parseExtra(new Map([["C.cs", code]]));
  assert.deepEqual(result.diagnostics, []);
  const [run, first, second, outer] = result.steps;
  assert.deepEqual(result.links.map(e => [e.from, e.to]), [
    [run.id, first.id], [run.id, second.id], [first.id, outer.id],
  ]);
  const localCalls = result.logic[0].steps.filter(s => s.label === "Call Local");
  assert.deepEqual(localCalls.map(s => s.opens), [first.opens, second.opens, undefined]);
});

test("only executable statements make entries; C# locals can call enclosing class methods", () => {
  const result = parseExtra(new Map([
    ["Store.cs", `#nullable enable
      namespace App { class Store {
        void Run() { Local(); void Local() { Save(); } }
        void Save() {}
      } }`],
    ["Store.php", "<?php declare(strict_types=1); namespace App; class Store { function save() {} }"],
  ]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.entries, []);
  assert.deepEqual(calls(result), [
    ["App.Store.Run", "App.Store.Run.Local"], ["App.Store.Run.Local", "App.Store.Save"],
  ]);
});

test("scripts are entries and do not leak command arguments, literals or directives", () => {
  const files = new Map([
    ["demo.csx", `\uFEFF#r "do-not-copy.dll"\n#load "🛒.csx"\nRun(); void Run() { Console.WriteLine("do-not-copy"); }`],
    ["demo.rb", `require "do-not-copy"\nmodule Start; def self.run; puts "do-not-copy"; end; end\nStart.run`],
    ["demo.php", `<?php namespace Start { function run() { echo "do-not-copy"; } run(); } ?>`],
    ["demo.sh", `#!/bin/bash\nrun() { echo do-not-copy; }\nrun --header "do-not-copy"`],
    ["demo.bash", `function run { printf '%s' "$PASSWORD"; }\nrun do-not-copy`],
  ]);
  const result = parseExtra(files);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.entries.length, files.size);
  assert.equal(result.links.length, files.size);
  for (const entry of result.entries) {
    const edge = result.links.find(link => link.from === entry.id)!;
    const target = result.steps.find(step => step.id === edge.to)!;
    assert.equal(target.source.file, entry.source.file);
    assert.match(target.label, /\.run$/i);
  }
  const script = result.logic.find(flow => flow.id === result.entries[0].opens)!;
  const call = script.steps[1].source;
  assert.equal(files.get(call.file)!.slice(call.start, call.end), "Run();");
  assert.equal(call.line, 3);
  assert.doesNotMatch(JSON.stringify(result), /do-not-copy|--header|PASSWORD/);
  const all = [...result.steps, ...result.links, ...result.logic, ...result.logic.flatMap(f => [...f.steps, ...f.edges])];
  assert.equal(new Set(all.map(item => item.id)).size, all.length);
});

test("Bash equality operators, elif paths, and early returns preserve reachable order", () => {
  const result = parseExtra(new Map([["branch.sh", `run() {
    if [[ "$1" == "yes" ]]; then ok; return 0
    elif [[ "$1" != "no" ]]; then maybe
    else exit 1
    fi
    finish
  }
  ok() { :; }
  maybe() { :; }
  finish() { :; }
  run "$1"`]]));
  assert.deepEqual(result.diagnostics, []);
  const [flow] = result.logic;
  assert.equal(flow.steps.filter(s => s.kind === "decision").length, 2);
  const finish = flow.steps.find(step => step.label === "Call finish")!;
  const maybe = flow.steps.find(step => step.label === "Call maybe")!;
  assert.deepEqual(flow.edges.filter(edge => edge.to === finish.id).map(edge => edge.from), [maybe.id]);
  assert.equal(result.links.length, 4);
});

test("Go uses directory/package scope, excludes parameter bindings and orders if initializers", () => {
  const result = parseExtra(new Map([
    ["app/main.go", `package main
func main(){ if x := check(); x { run() } }
func shadow(run func()){ run() }
`],
    ["app/lib.go", "package main\nfunc run(){}\nfunc check() bool { return true }\n"],
    ["other/main.go", "package main\nfunc run(){}\n"],
  ]));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.entries.map(step => step.label), ["main.main"]);
  assert.deepEqual(calls(result), [["main.main", "main.check"], ["main.main", "main.run"]]);
  assert.deepEqual(result.steps.filter(s => s.label === "main.run").map(s => [s.scope?.module, s.source.file]),
    [["main", "app/lib.go"], ["main", "other/main.go"]]);
  assert.equal(result.steps.find(s => s.id === result.links[1].to)?.source.file, "app/lib.go");
  assert.deepEqual(result.logic[0].steps.map(step => step.kind), ["entry", "action", "decision", "action", "result"]);
});

test("bad syntax and excessive nesting fail closed without suppressing later files", () => {
  const result = parseExtra(new Map([
    ["bad.cs", "class Test { void Broken( {"],
    ["bad.rb", "def broken(\n"],
    ["bad.php", "<?php function broken( {"],
    ["bad.go", "package main\nfunc broken( {\n"],
    ["bad.sh", "if true; then\n"],
    ["deep.cs", `class Test { void Deep() { ${"if (x) {".repeat(90)} Work(); ${"}".repeat(90)} } }`],
    ["good.bash", "echo hello"],
  ]));
  assert.equal(result.diagnostics.filter(d => d.includes("Syntax error")).length, 5);
  assert.ok(result.diagnostics.some(d => d.includes("Analysis limit")));
  assert.deepEqual(result.steps.map(step => step.source.file), ["good.bash"]);
});
