import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../server/analyze.js";

test("script symbols preserve owners, typed signatures and exact read/write sites under shadowing", () => {
  const text = `namespace Ledger {
    export class Account {
      balance: number = 0;
      add(amount: number): number {
        let balance = amount;
        if (balance) { let balance = 1; this.balance += balance; }
        this.balance = balance;
        return this.balance++;
      }
    }
  }`;
  const result = analyze(new Map([["ledger.ts", text]]));
  const { symbols, scopes, references, modules } = result.semantic!;
  const field = symbols.find(s => s.kind === "field" && s.name === "balance")!;
  const method = symbols.find(s => s.kind === "method" && s.name === "add")!;
  const account = symbols.find(s => s.kind === "class" && s.name === "Account")!;
  const owner = (scope: string) => scopes.find(s => s.id === scope)?.ownerSymbolId;
  assert.ok(modules.some(m => m.kind === "namespace" && m.name === "Ledger"));
  assert.equal(owner(account.scopeId), symbols.find(s => s.kind === "namespace")!.id);
  assert.equal(owner(field.scopeId), account.id);
  assert.equal(method.scopeId, field.scopeId);
  assert.equal(field.type?.sourceText, "number");
  assert.equal(method.signature?.returnType?.sourceText, "number");
  const param = symbols.find(s => s.id === method.signature!.parameters[0].symbolId)!;
  assert.equal(param.name, "amount");
  assert.equal(param.type?.sourceText, "number");
  assert.equal(owner(param.scopeId), method.id);
  const locals = symbols.filter(s => s.kind === "local" && s.name === "balance");
  assert.equal(locals.length, 2);
  assert.notEqual(locals[0].scopeId, locals[1].scopeId);
  const uses = references.filter(r => r.name === "this.balance");
  assert.deepEqual(uses.map(r => r.mode), ["both", "write", "both"]);
  for (const { reference, symbolId } of uses) {
    assert.equal(text.slice(reference.start, reference.end), "this.balance");
    assert.equal(symbolId, field.id);
  }
  const flow = result.flows.find(f => f.id === method.bodyWorkflowId)!;
  const update = flow.steps.find(s => s.source.start === text.indexOf("this.balance +="))!;
  assert.ok(update.writes?.some(r => r.symbolId === field.id));
  assert.ok(update.reads?.some(r => r.symbolId === field.id));
  const local = (value: string) => locals.find(s => s.occurrences[0].source.start === text.indexOf(value))!;
  assert.ok(update.reads?.some(r => r.symbolId === local("balance = 1").id));
  assert.equal(references.find(r => r.reference.start === text.lastIndexOf("balance;"))?.symbolId,
    local("balance = amount").id);
});

test("import aliases and typed members link to data-only files; unknown receivers stay unresolved", () => {
  const result = analyze(new Map([
    ["view.tsx", `import { Cart as Bag, total as sum } from "./model.js";
      export const View = (cart: Bag, unknown: any) =>
        <button onClick={() => sum(cart.count)}>{unknown.count}{cart.count}</button>;`],
    ["model.ts", `export interface Cart { count: number; take(n: number): boolean }
      export type Info = { label: string };
      export class Data { count = 1; }
      export declare function total(n: number): number;`],
    ["bad.ts", "class Broken { x = ; }"],
  ]));
  const { symbols, references } = result.semantic!;
  const count = symbols.find(s => s.kind === "property" && s.name === "count")!;
  assert.ok(symbols.some(s => s.name === "label" && s.type?.sourceText === "string"));
  assert.ok(symbols.some(s => s.kind === "field" && s.name === "count"));
  assert.ok(symbols.some(s => s.kind === "import" && s.name === "Bag"));
  assert.ok(!symbols.some(s => s.name === "Broken"));
  const take = symbols.find(s => s.name === "take")!;
  assert.equal(take.signature?.returnType?.sourceText, "boolean");
  assert.equal(take.signature?.parameters.length, 1);
  const sum = references.find(r => r.name === "sum")!;
  assert.equal(sum.symbolId, symbols.find(s => s.name === "total")!.id);
  assert.ok(symbols.some(s => s.kind === "lambda" && s.bodyWorkflowId === sum.workflowId));
  assert.deepEqual(references.filter(r => r.name === "cart.count").map(r => r.symbolId), [count.id, count.id]);
  assert.ok(references.some(r => r.name === "unknown.count" && !r.symbolId));
  assert.ok(!references.some(r => ["count", "number", "Bag", "button", "onClick"].includes(r.name)));
});

test("constructor properties, implicit JS fields and destructuring resolve to distinct bindings", () => {
  const { symbols, references } = analyze(new Map([
    ["typed.ts", `class A { constructor(public n: number) { this.n = n; } }`],
    ["plain.js", `class B { constructor(n) { this.n = n; } reset() { this.n = 0; } bump({delta}) {
      this.n += delta; ({delta} = next); return {delta};
    } }`],
  ])).semantic!;
  const fields = symbols.filter(s => s.kind === "field" && s.name === "n");
  assert.equal(fields.length, 2);
  const members = references.filter(r => r.name === "this.n");
  assert.equal(members.length, 4);
  assert.notEqual(members[0].symbolId, members[1].symbolId);
  assert.ok(members.slice(1).every(r => r.symbolId === members[1].symbolId));
  assert.ok(members.every(r => fields.some(f => f.id === r.symbolId)));
  const params = symbols.filter(s => s.kind === "parameter" && s.name === "n");
  assert.deepEqual(references.filter(r => r.name === "n" && r.mode === "read").map(r => r.symbolId),
    params.map(p => p.id));
  const delta = symbols.find(s => s.kind === "parameter" && s.name === "delta")!;
  assert.deepEqual(references.filter(r => r.symbolId === delta.id).map(r => r.mode), ["read", "write", "read"]);
});

test("indexed assignments read their receiver and key, without guessing the dynamic target", () => {
  const { symbols, references } = analyze(new Map([["indexed.ts", `
    class Counter {
      #step = 1;
      count = 0;
      bump(key: string) { this["count"] += this.#step; this[key] = 0; }
    }
  `]])).semantic!;
  const at = (name: string) => references.find(r => r.name === name)!;
  assert.equal(at('this["count"]').symbolId, symbols.find(s => s.name === "count")!.id);
  assert.equal(at('this["count"]').mode, "both");
  assert.equal(at("this.#step").symbolId, symbols.find(s => s.name === "#step")!.id);
  assert.equal(at("this[key]").mode, "write");
  assert.equal(at("this[key]").symbolId, undefined);
  assert.equal(at("key").mode, "read");
  assert.equal(at("key").symbolId, symbols.find(s => s.name === "key")!.id);
});

test("EJS references point into the raw template, excluding comments and generated delimiters", () => {
  const text = "🧭<%# hidden %>\r\n<% let price = input; %><%= ++price %>";
  const { symbols, references } = analyze(new Map([["view.EJS", text]])).semantic!;
  const use = references.find(r => r.name === "price" && r.mode === "both")!;
  assert.equal(use.symbolId, symbols.find(s => s.name === "price")!.id);
  assert.equal(use.reference.start, text.lastIndexOf("price"));
  assert.equal(use.reference.end, use.reference.start + "price".length);
  assert.equal(use.reference.startLine, 2);
  assert.equal(use.reference.endLine, 2);
  assert.ok(!references.some(r => r.name === "hidden"));
});
