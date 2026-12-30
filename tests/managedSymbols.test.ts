import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../server/analyze.js";
import { graphReader } from "../server/graph.js";
import { nodeReferences } from "../server/references.js";

for (const { file, receiver, code } of [
  {
    file: "shop/price.py", receiver: "self",
    code: `# 🧭
class Price:
    def __init__(self, memberPrice: int):
        self.memberPrice: int = memberPrice
    def update(self, memberPrice: int) -> int:
        delta: int = memberPrice
        self.memberPrice += delta
        return self.memberPrice`,
  },
  {
    file: "Price.java", receiver: "this",
    code: `/* 🧭 */ package shop;
class Price {
    Price(int memberPrice) { this.memberPrice = memberPrice; }
    int update(int memberPrice) {
        int delta = memberPrice;
        this.memberPrice += delta;
        return this.memberPrice;
    }
    int memberPrice;
}`,
  },
]) {
  test(`${file}: receiver-qualified reads and writes link to the field, not the parameter`, () => {
    const result = analyze(new Map([[file, code]]));
    const { symbols, references, scopes } = result.semantic!;
    const fields = symbols.filter(s => s.kind === "field" && s.name === "memberPrice");
    assert.equal(fields.length, 1);
    const [field] = fields;
    assert.equal(field.type?.sourceText, "int");
    assert.equal(scopes.find(s => s.id === field.scopeId)?.name, "Price");
    const method = symbols.find(s => s.kind === "method" && s.name === "update")!;
    assert.equal(method.signature?.returnType?.sourceText, "int");
    const parameter = method.signature!.parameters.at(-1)!.symbolId;
    assert.equal(symbols.find(s => s.id === parameter)?.type?.sourceText, "int");
    const flow = result.flows.find(f => f.id === method.bodyWorkflowId)!;
    const init = flow.steps.find(s => s.label.includes("= memberPrice"))!;
    assert.ok(init.reads?.some(r => r.symbolId === parameter));
    const local = symbols.find(s => s.kind === "local" && s.name === "delta")!;
    assert.ok(init.writes?.some(r => r.symbolId === local.id));
    const update = flow.steps.find(s => s.label.includes("+="))!;
    assert.ok(update.reads?.some(r => r.symbolId === local.id));
    assert.ok(update.reads?.some(r => r.symbolId === field.id));
    assert.ok(update.writes?.some(r => r.symbolId === field.id));
    const uses = references.filter(r => r.symbolId === field.id);
    assert.deepEqual(uses.map(r => r.mode).sort(), ["both", "read", "write"]);
    for (const { name, reference } of uses) {
      assert.equal(name, `${receiver}.memberPrice`);
      assert.equal(code.slice(reference.start, reference.end), name);
    }
  });
}

test("data-only classes, package membership and abstract signatures survive without workflows", () => {
  const result = analyze(new Map([
    ["shop/__init__.py", ""],
    ["shop/models.py", "class Data:\n    amount: float\n"],
    ["Item.java", "package shop.data; record Item(int count) {}"],
    ["Store.java", "package shop.data; interface Store { Item get(String key); }"],
  ]));
  const { symbols, modules } = result.semantic!;
  const pkg = modules.find(m => m.kind === "package" && m.name === "shop")!;
  assert.ok(modules.some(m => m.kind === "submodule" && m.name === "shop.models" && m.parentId === pkg.id));
  assert.equal(symbols.find(s => s.kind === "package" && s.name === "shop.data")?.occurrences.length, 2);
  assert.ok(symbols.some(s => s.kind === "class" && s.name === "Data"));
  assert.ok(symbols.some(s => s.kind === "field" && s.name === "amount" && s.type?.sourceText === "float"));
  assert.ok(symbols.some(s => s.kind === "field" && s.name === "count" && s.type?.sourceText === "int"));
  const get = symbols.find(s => s.kind === "method" && s.name === "get")!;
  assert.equal(get.signature?.returnType?.sourceText, "Item");
  assert.equal(get.signature?.parameters.length, 1);
  assert.equal(get.bodyWorkflowId, undefined);
});

test("Python: method receivers are lexical, and unrelated attributes stay unresolved", () => {
  const { symbols, references } = analyze(new Map([["price.py", `
class Price:
    value: int
    def run(self, other):
        self.value = other.value
        calc = lambda n: self.value + n
        shadow = lambda self: self.value
        return value
    @staticmethod
    def unrelated(self):
        return self.value
`]])).semantic!;
  const field = symbols.find(s => s.kind === "field" && s.name === "value")!;
  assert.equal(symbols.filter(s => s.kind === "lambda").length, 2);
  assert.equal(references.filter(r => r.symbolId === field.id).length, 2);
  assert.equal(references.filter(r => r.name === "self.value" && !r.symbolId).length, 2);
  assert.ok(references.some(r => r.name === "other.value" && !r.symbolId));
  assert.ok(references.some(r => r.name === "value" && !r.symbolId));
});

test("Python: a later initializer declares an implicit field; indexed updates read the container", () => {
  const { symbols, references } = analyze(new Map([["cart.py", `
class Cart:
    def add(self, index: int, delta: int = 1):
        self.items[index] += delta
    def __init__(self, items: list[int]):
        self.items = items
`]])).semantic!;
  const field = symbols.find(s => s.kind === "field" && s.name === "items")!;
  const init = symbols.find(s => s.kind === "constructor")!;
  assert.equal(init.scopeId, field.scopeId);
  assert.ok(init.bodyWorkflowId);
  const param = symbols.find(s => s.id === init.signature!.parameters.at(-1)!.symbolId)!;
  assert.equal(param.type?.sourceText, "list[int]");
  assert.ok(references.some(r => r.name === "items" && r.symbolId === param.id));
  assert.deepEqual(references.filter(r => r.symbolId === field.id).map(r => r.mode), ["read", "write"]);
});

test("decorators and annotations preserve names and order without arguments or false static receivers", () => {
  const { symbols } = analyze(new Map([
    ["cart.py", `@ui.register("hidden")
class Cart:
    @builtins.staticmethod
    @ui.action("hidden")
    def create(self, data: dict[str, list[int]]) -> int | None:
        self.unrelated = data
        return None`],
    ["App.java", `@Deprecated class App { @api.Get("hidden") String load() { return ""; } }`],
    ["a.ts", `@ui.component("hidden") class View {
      @readonlyField items: Map<string, number[]>;
      constructor(@Inject() public service: Service) {}
      action: ((x: number) => string) | undefined;
      dataList: readonly number[];
      first: Foo[0];
    }`],
  ])).semantic!;
  const get = (name: string) => symbols.find(s => s.name === name)!;
  assert.deepEqual(get("Cart").decorators, ["ui.register"]);
  assert.deepEqual(get("create").decorators, ["builtins.staticmethod", "ui.action"]);
  assert.ok(!get("unrelated"));
  assert.equal(get("data").type!.arguments![1].name, "list");
  assert.equal(get("create").signature!.returnType!.normalized, "union");
  assert.deepEqual(get("App").decorators, ["Deprecated"]);
  assert.deepEqual(get("load").decorators, ["api.Get"]);
  assert.deepEqual(get("View").decorators, ["ui.component"]);
  assert.deepEqual(get("items").decorators, ["readonlyField"]);
  assert.equal(get("items").type!.arguments![1].normalized, "array");
  assert.equal(symbols.find(s => s.kind === "field" && s.name === "service")!.decorators, undefined);
  assert.deepEqual(symbols.find(s => s.kind === "parameter" && s.name === "service")!.decorators, ["Inject"]);
  assert.equal(get("action").type!.normalized, "union");
  assert.equal(get("action").type!.arguments![0].normalized, "function");
  assert.deepEqual(get("dataList").type!.qualifiers, ["readonly"]);
  assert.equal(get("first").type!.normalized, "other");
});

test("Java: cross-package imported field calls bind to the imported interface/class method", () => {
  const result = analyze(new Map([
    ["UserService.java", "package app.service; public interface UserService { String getUserByLogin(String dto); }"],
    ["UserController.java", `package app.controller;
import app.service.UserService;
public class UserController {
    public UserService userService;
    public String login(String dto) {
        String resp = userService.getUserByLogin(dto);
        return resp;
    }
}`],
  ]));
  const { symbols, references } = result.semantic!;
  const method = symbols.find(s => s.kind === "method" && s.name === "getUserByLogin")!;
  const call = references.find(r => r.name === "getUserByLogin")!;
  assert.equal(call.symbolId, method.id);
  assert.ok(call.call);
});

test("C# and Go: method calls on typed receivers bind to the declared type's method", () => {
  const cs = analyze(new Map([
    ["UserService.cs", "namespace App.Services { public class UserService { public string GetUser(string id) => id; } }"],
    ["Controller.cs", `using App.Services;
namespace App.Controllers {
  public class Controller {
    private UserService svc;
    public string Run(string id) { return svc.GetUser(id); }
  }
}`],
  ])).semantic!;
  const csMethod = cs.symbols.find(s => s.kind === "method" && s.name === "GetUser")!;
  assert.equal(cs.references.find(r => r.name === "GetUser")?.symbolId, csMethod.id);

  const go = analyze(new Map([
    ["svc.go", `package app
type Service struct{}
func (s *Service) GetUser(id string) string { return id }
func Handle(svc *Service, id string) string { return svc.GetUser(id) }`],
  ])).semantic!;
  const goMethod = go.symbols.find(s => s.kind === "method" && s.name === "GetUser")!;
  assert.equal(go.references.find(r => r.name === "GetUser")?.symbolId, goMethod.id);
});

test("Java: a method call on a typed local binds to the declared class member", () => {
  const result = analyze(new Map([
    ["LoginDto.java", "package app; class LoginDto { String getEmail() { return \"\"; } }"],
    ["LoginService.java", `package app; class LoginService {
    String check(LoginDto loginDto, Object other) {
        String email = loginDto.getEmail();
        return other.getEmail() + email;
    }
}`],
  ]));
  const { symbols, references } = result.semantic!;
  const getEmail = symbols.find(s => s.kind === "method" && s.name === "getEmail")!;
  const calls = references.filter(r => r.name === "getEmail");
  const bound = calls.filter(r => r.symbolId === getEmail.id);
  assert.equal(bound.length, 1);
  assert.ok(bound[0].call);
  assert.equal(calls.filter(r => !r.symbolId).length, 1);
  const check = symbols.find(s => s.name === "check")!;
  const flow = result.flows.find(f => f.id === check.bodyWorkflowId)!;
  const step = flow.steps.find(s => s.label.includes("getEmail") && s.label.includes("email"))!;
  assert.ok(step.reads?.some(r => r.symbolId === getEmail.id));
  assert.ok(flow.steps.some(s => s.opens === getEmail.bodyWorkflowId));
});

test("Java: block locals shadow fields only inside their scope; lambda parameters stay distinct", () => {
  const { symbols, references } = analyze(new Map([["A.java", `
class A {
    int count;
    void change(A other) {
        { int count = 1; count++; }
        ++count;
        other.count--;
        F fn = count -> count + this.count;
    }
}`]])).semantic!;
  const id = (kind: string) => symbols.find(s => s.kind === kind && s.name === "count")!.id;
  assert.equal(symbols.find(s => s.kind === "lambda")?.signature?.parameters[0]?.symbolId, id("parameter"));
  assert.ok(references.some(r => r.symbolId === id("local") && r.mode === "both"));
  assert.ok(references.some(r => r.symbolId === id("field") && r.mode === "both"));
  assert.ok(references.some(r => r.symbolId === id("parameter") && r.mode === "read"));
  assert.ok(references.some(r => r.symbolId === id("field") && r.name === "this.count"));
  assert.ok(references.some(r => r.symbolId === id("field") && r.name === "other.count" && r.mode === "both"));
});

for (const [file, code, name, use] of [
  ["U.java", "package a; enum Color { RED, BLUE } class U { boolean f(Color c) { return c == Color.RED; } }", "RED", "Color.RED"],
  ["s.py", "from enum import Enum\nclass Color(Enum):\n    RED = 1\n    BLUE = 2\ndef f():\n    return Color.RED", "RED", "Color.RED"],
  ["s.cs", "namespace A { enum Color { RED, BLUE } class U { Color F() { return Color.RED; } } }", "RED", "Color.RED"],
  ["s.php", "<?php\nenum Color { case RED; case BLUE; } class U { function f() { return Color::RED; } }", "RED", "Color::RED"],
  ["s.cpp", "enum class Color { RED, BLUE }; Color f() { return Color::RED; }", "RED", "Color::RED"],
  ["s.ts", "enum Color { RED, BLUE }\nexport function f() { return Color.RED; }", "RED", "Color.RED"],
]) {
  test(`${file}: an enum gets a diagram of its values, and uses link to the value`, () => {
    const result = analyze(new Map([[file, code]]));
    const { symbols, references } = result.semantic!;
    const color = symbols.find(s => s.kind === "enum" && s.name === "Color")!;
    const diagrams = result.flows.filter(f => f.classDiagram && f.ownerSymbolId === color.id);
    assert.equal(diagrams.length, 1);
    assert.deepEqual(diagrams[0].classDiagram!.members.map(m => [m.kind, m.signature]), [["value", "RED"], ["value", "BLUE"]]);
    assert.ok(result.flows.some(f => f.id.startsWith("component:") && f.steps.some(s => s.opens === diagrams[0].id)));
    const value = symbols.find(s => s.kind === "enumMember" && s.name === name)!;
    assert.ok(references.some(r => r.name === use && r.symbolId === value.id && r.workflowId));
  });
}

test("Java: an imported class used as a static receiver links to the class and its method", () => {
  const { symbols, references } = analyze(new Map([
    ["Mapper.java", "package a.map; public class Mapper { public static int convert(int id) { return id; } }"],
    ["U.java", "package a.use; import a.map.Mapper; class U { int f() { return Mapper.convert(1); } }"],
  ])).semantic!;
  for (const [kind, name] of [["class", "Mapper"], ["method", "convert"]]) {
    const { id } = symbols.find(s => s.kind === kind && s.name === name)!;
    assert.ok(references.some(r => r.name === name && r.symbolId === id));
  }
});

test("Java: Lombok accessors link to their field only when the annotation generates them", () => {
  const { symbols, references } = analyze(new Map([
    ["Dto.java", "package a; import lombok.Getter; @Getter class Dto { String email; }"],
    ["Plain.java", "package a; class Plain { String email; }"],
    ["U.java", "package a; class U { void f(Dto dto, Plain plain) { dto.getEmail(); dto.setEmail(null); plain.getEmail(); } }"],
  ])).semantic!;
  const dto = symbols.find(s => s.name === "Dto")!;
  const email = symbols.find(s => s.kind === "field" && s.scopeId === `scope:${dto.id}`)!;
  assert.deepEqual(references.filter(r => /^[gs]etEmail$/.test(r.name)).map(r => r.symbolId), [email.id, undefined, undefined]);
});

test("Java: a case label names a value of the switched enum", () => {
  const { symbols, references } = analyze(new Map([["U.java", `package a; enum Status { ON, OFF }
class U { void f(Status s) { switch (s) { case OFF: g(); } } void g() {} }`]])).semantic!;
  const off = symbols.find(s => s.kind === "enumMember" && s.name === "OFF")!;
  assert.ok(references.some(r => r.name === "OFF" && r.symbolId === off.id));
});

for (const [file, code] of [
  ["s.java", "interface Repo { int find(int id); } class Sql implements Repo { public int find(int id) { return id; } }"],
  ["s.cs", "interface Repo { int find(int id); } class Sql : Repo { public int find(int id) { return id; } }"],
  ["s.php", "<?php\ninterface Repo { function find($id); } class Sql implements Repo { function find($id) { return $id; } }"],
  ["s.ts", "interface Repo { find(id: number): number }\nexport class Sql implements Repo { find(id: number) { return id; } }"],
  ["s.cpp", "struct Repo { virtual int find(int id) = 0; }; struct Sql : public Repo { int find(int id) { return id; } };"],
  ["s.py", "class Repo:\n    def find(self, id): pass\nclass Sql(Repo):\n    def find(self, id):\n        return id"],
]) {
  test(`${file}: a declared method links to the workflow that implements it`, async () => {
    const snapshot = analyze(new Map([[file, code]]));
    const { symbols, scopes } = snapshot.semantic!;
    const method = (owner: string) => symbols.find(s => s.kind === "method" && s.name === "find"
      && scopes.find(scope => scope.id === s.scopeId)?.name === owner)!;
    const base = method("Repo"), actual = method("Sql");
    assert.deepEqual(actual.overrides, [base.id]);
    const type = scopes.find(s => s.id === base.scopeId)!.ownerSymbolId;
    const diagrams = snapshot.flows.filter(f => f.classDiagram && f.ownerSymbolId === type);
    assert.equal(diagrams.length, 1);
    assert.equal(diagrams[0].steps.filter(s => s.symbolId === base.id).length, 1);
    const step = diagrams[0].steps.find(s => s.symbolId === base.id)!;
    const reader = graphReader(async () => ({ ...snapshot, project: "test", projectId: "test", revision: "test", fileCount: 1 }));
    const { groups } = await nodeReferences(reader, [{ section: "", flowId: diagrams[0].id, stepId: step.id }]);
    const site = groups.find(g => g.symbolId === base.id)!.sites.find(s => s.role === "implementation")!;
    assert.equal(site.location?.flowId, actual.bodyWorkflowId);
    assert.ok(site.location?.flowId);
  });
}

test("Java: data-only types get a diagram, inherited fields resolve, and unknown receivers stay unresolved", () => {
  const result = analyze(new Map([
    ["Base.java", "package a; class Base { int id; }"],
    ["Item.java", "package a; class Item extends Base { int count; }"],
    ["U.java", "package a; class U { int f(Item item, Missing other) { return item.id + item.count + other.count; } }"],
  ]));
  const { symbols, references } = result.semantic!;
  const field = (name: string) => symbols.find(s => s.kind === "field" && s.name === name)!.id;
  const bound = (name: string) => references.find(r => r.name === name)?.symbolId;
  assert.equal(bound("item.id"), field("id"));
  assert.equal(bound("item.count"), field("count"));
  assert.equal(bound("other.count"), undefined);
  assert.deepEqual(result.flows.find(f => f.classDiagram?.name === "Item")?.classDiagram?.members.map(m => m.signature), ["count: int"]);
});
