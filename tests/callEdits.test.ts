import assert from "node:assert/strict";
import test from "node:test";
import { analyze, programFor } from "../server/analyze.js";
import { addCallFields, patchCall } from "../server/callEdits.js";
import type { Field, Files } from "../shared.js";

function fixture(source: string, file = "app.ts") {
  const files: Files = new Map([[file, source], ["other.ts", "export function remote() {}"]]);
  const { flows } = analyze(files);
  const fields: Field[] = [];
  addCallFields(programFor(files), flows, fields);
  const steps = flows.flatMap(flow => flow.steps);
  return { fields, files, steps };
}

test("call operations belong only to the exact logic statement, not shared value fields", () => {
  const code = `function run(n: number) {
    if (n) { log(); }
    log();
    return 2;
  }
  export function log() {}`;
  const { fields, files, steps } = fixture(code);
  const calls = steps.filter(step => step.callEdit);
  assert.deepEqual(calls.map(step => step.source.start), [code.indexOf("log();"), code.lastIndexOf("log();")]);
  assert.equal(new Set(fields.map(field => field.id)).size, 5);
  assert.ok(!steps.some(step => step.fields.some(id => fields.some(field => field.id === id))));
  const insert = fields.find(field => field.id === calls[1].insertCall)!;
  const remove = fields.find(field => field.id === calls[1].callEdit)!;
  assert.deepEqual([insert.kind, insert.value, insert.options], ["insertCall", "", ["log"]]);
  assert.deepEqual([remove.kind, remove.value, remove.options], ["removeCall", "false", ["true"]]);
  assert.match(remove.label, /log\(\)/);
  const changed = patchCall(files, remove, "true");
  assert.deepEqual([...changed], [["app.ts", code.replace("\n    log();", "")]]);
  assert.equal(files.get("app.ts"), code);
});

test("JS, TS, JSX and TSX round-trip with indentation, comments, UTF-16 offsets and line endings intact", () => {
  for (const ext of ["js", "ts", "jsx", "tsx"]) {
    const file = `app.${ext}`;
    const semi = ext.startsWith("t") ? ";" : "";
    const eol = ext.endsWith("x") ? "\r\n" : "\n";
    const result = `return ${ext.endsWith("x") ? "<div />" : "42"}${semi} // keep`;
    const source = ["\uFEFF/* 🧭 */ function run() {", "\t'use strict';", "\t" + result, "}", "function $log() {}"].join(eol);
    const { files, fields } = fixture(source, file);
    assert.equal(fields.length, 1);
    const next = patchCall(files, fields[0], "$log").get(file)!;
    assert.equal(next, source.replace(result, `$log()${semi}${eol}\t${result}`));
    const inserted = fixture(next, file);
    const remove = inserted.fields.find(field => field.kind === "removeCall")!;
    assert.equal(patchCall(inserted.files, remove, "true").get(file), source);
  }
});

test("inline statements retain their neighbors and trailing comments", () => {
  const source = "function log() {} function run() { log(); /* keep */ return 1; }";
  const { files, fields } = fixture(source);
  const insert = fields.find(field => field.start === source.indexOf("return"))!;
  assert.equal(patchCall(files, insert, "log").get("app.ts"), source.replace("return", "log(); return"));
  const remove = fields.find(field => field.kind === "removeCall")!;
  assert.equal(patchCall(files, remove, "true").get("app.ts"), source.replace("log(); ", ""));
});

test("a leading directive stays with its statement, never with a new or unrelated call", () => {
  const source = "function log() {} function run() {\n  // @ts-ignore\n  log();\n}";
  const { files, fields } = fixture(source);
  assert.deepEqual(fields.map(field => field.kind), ["insertCall"]);
  assert.equal(patchCall(files, fields[0], "log").get("app.ts"), source.replace("//", "log();\n  //"));
});

test("offer only unambiguous in-scope local ordinary zero-parameter declarations", () => {
  const { fields } = fixture(`import { remote } from "./other";
    declare function ambient(): void;
    function overloaded(): void;
    function overloaded() {}
    function* generator() {}
    async function later() {}
    function generic<T>() {}
    function optional(n = 1) {}
    function secretKey() {}
    function hidden() {}
    function shadow() {}
    function ok() {}
    const arrow = () => {};
    function run(hidden: () => void) {
      function nested() {}
      hidden(); shadow(); remote(); nested(); arrow(); later(); ok();
      const shadow = () => {};
    }`);
  assert.ok(fields.length);
  assert.ok(fields.filter(f => f.kind === "insertCall").every(f => f.options?.join() === "ok"));
  assert.deepEqual(fields.filter(f => f.kind === "removeCall").map(f => f.label.split(" ")[1]), ["ok()"]);
});

test("exclude reassigned, conflicting and shadowed targets", () => {
  for (const extra of ["log = replacement;", "({log} = values);", "log++;", "const log = replacement;", "function log() {}"]) {
    const { fields } = fixture(`function log() {} function run() { log(); } ${extra}`, "app.js");
    assert.deepEqual(fields, [], extra);
  }
  assert.deepEqual(fixture("function log() {} function run(log) { log(); }").fields, []);
  const independent = fixture("function log() {} function shadow(log) { log = 1; } function run() { log(); }");
  assert.ok(independent.fields.some(field => field.kind === "removeCall"));
});

test("exclude direct and transitive callers of the owner without confusing shadowed names", () => {
  const source = `function helper() { return 1; }
    function run() { return helper(); }
    function bridge(n: number) { if (n) run(); }
    const relay = () => bridge(1);
    function outer() { relay(); }
    function different() { function helper() {} helper(); }`;
  const { files, fields } = fixture(source);
  const insert = fields.find(f => f.start === source.indexOf("return 1"))!;
  assert.deepEqual(insert.options, ["different"]);
  for (const name of ["helper", "run", "outer"]) {
    assert.throws(() => patchCall(files, { ...insert, options: [name] }, name));
  }
  const bare = fixture("function run() { return helper(); } function helper() { return 1; }");
  assert.equal(bare.steps.find(s => s.label === "return 1;")!.insertCall, undefined);
});

test("recursive and mutually recursive calls can be removed even with no insertion options", () => {
  for (const source of ["function a() { a(); }", "function a() { b(); } function b() { a(); }"]) {
    const { files, fields, steps } = fixture(source);
    const calls = steps.filter(step => step.callEdit);
    assert.equal(calls.length, source.match(/\(\);/g)!.length);
    assert.ok(calls.every(step => !step.insertCall));
    for (const step of calls) {
      const remove = fields.find(field => field.id === step.callEdit)!;
      assert.equal(patchCall(files, remove, "true").get("app.ts"), source.replace(`${step.label} `, ""));
    }
  }
});

test("large candidate sets disable insertion but keep safe removals", () => {
  const source = Array.from({ length: 65 }, (_, i) => `function fn${i}() {}`).join("\n")
    + "\nfunction owner(n: number) { fn0(); return n; }";
  const { files, fields, steps } = fixture(source);
  assert.deepEqual(fields.map(field => field.kind), ["removeCall"]);
  assert.ok(steps.every(step => !step.insertCall));
  assert.equal(patchCall(files, fields[0], "true").get("app.ts"), source.replace("fn0(); ", ""));
});

test("exclude non-statements, unbraced branches, nested tests and unsafe call forms", () => {
  const { fields, steps } = fixture(`function log() {}
    const concise = () => log();
    function run(n: number) {
      if (n) log();
      if (items.some(() => { log(); return true; })) return 1;
      object.log(); log?.(); log(1); log<string>(); (log)(); log(/* keep */);
      const value = log();
      return log();
    }`);
  assert.ok(!fields.some(f => f.kind === "removeCall"));
  assert.ok(steps.filter(s => s.label === "log();" || s.label === "log()" || s.kind === "decision")
    .every(s => !s.insertCall));
});

test("deletion never merges adjacent expressions or activates a directive", () => {
  for (const body of ["a()\nlog();\n[1].map(fn);", "a()\nlog();\n(b)();", `log(); "use strict";`]) {
    const { fields } = fixture(`function log() {} function run() { ${body} }`);
    assert.ok(!fields.some(field => field.kind === "removeCall"));
  }
});

test("reject arbitrary source, forged options, invalid actions and mismatched spans", () => {
  const source = "function log() {} function run() { log(); }";
  const { files, fields } = fixture(source);
  const [insert, remove] = fields;
  for (const value of ["", "log()", "log(); other", "log\n", "remote", "run"]) {
    assert.throws(() => patchCall(files, insert, value));
    assert.throws(() => patchCall(files, { ...insert, options: [value] }, value));
  }
  assert.throws(() => patchCall(files, remove, "false"));
  assert.throws(() => patchCall(files, { ...remove, end: remove.end - 1 }, "true"));
  assert.throws(() => patchCall(files, { ...insert, file: "missing.js" }, "log"));
  assert.throws(() => patchCall(new Map([["app.ts", source.replaceAll("log", "foo")]]), remove, "true"));
});
