import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Field, Files } from "../shared.js";
import { commit, patch } from "../server/sync.js";

function field(source: string, kind: Field["kind"], token: string, value = token, file = "app.ts"): Field {
  const start = source.indexOf(token);
  assert.notEqual(start, -1);
  return { file, id: token, label: token, line: 1, start, end: start + token.length, kind, value };
}

test("edits only changed spans, applying nested token edits before a condition inversion", () => {
  const condition = "n >= 1_000 && name !== 'old'";
  const source = `// 🐳\r\nif (${condition}) return true; // keep\r\n`;
  const files: Files = new Map([["app.ts", source], ["other.js", "const x = false;"]]);
  const fields = [
    field(source, "invert", condition, "false"),
    { ...field(source, "operator", ">="), options: [">=", "<"] },
    field(source, "number", "1_000"), field(source, "string", "'old'", "old"),
    field(source, "boolean", "true"), field("const x = false;", "boolean", "false", "false", "other.js"),
  ];
  const edits = [
    { id: "1_000", value: "2.5e3" }, { id: "true", value: "false" },
    { id: condition, value: "true" }, { id: "'old'", value: "O'Neil\\\n" },
    { id: ">=", value: "<" }, { id: "false", value: "false" },
  ];
  const expected = "// 🐳\r\nif (!(n < 2.5e3 && name !== 'O\\'Neil\\\\\\n')) return false; // keep\r\n";
  assert.deepEqual(patch(files, fields, edits), new Map([["app.ts", expected]]));
  assert.equal(files.get("app.ts"), source);
  assert.equal(patch(files, fields, fields.map(({ id, value }) => ({ id, value }))).size, 0);
});

test("supports a condition consisting of exactly one editable literal", () => {
  const source = "if (true) run();";
  const fields = [field(source, "boolean", "true"), { ...field(source, "invert", "true", "false"), id: "swap" }];
  const edits = [{ id: "true", value: "false" }, { id: "swap", value: "true" }];
  assert.equal(patch(new Map([["app.ts", source]]), fields, edits).get("app.ts"), "if (!(false)) run();");
});

test("keeps strings data in JavaScript, templates and JSX attributes", () => {
  const source = 'const x = "a"; const y = `b`; const el = <A text="c" />;';
  const fields = ['"a"', "`b`", '"c"'].map(token => field(source, "string", token, token[1], "view.jsx"));
  const edits = [
    { id: '"a"', value: '"; run(); //' }, { id: "`b`", value: "`${run()}" },
    { id: '"c"', value: '" onClick={run} & <' },
  ];
  const result = patch(new Map([["view.jsx", source]]), fields, edits);
  assert.equal(result.get("view.jsx"), 'const x = "\\"; run(); //"; const y = `\\`\\${run()}`; const el = <A text="&quot; onClick={run} &amp; &lt;" />;');
});

test("rejects unknown and duplicate IDs, malformed values, unlisted options and raw code", () => {
  const text = "if (n < 2) app.get('/', () => false);";
  const files: Files = new Map([["app.ts", text]]);
  const fields = [
    field(text, "number", "2"), field(text, "boolean", "false"), field(text, "invert", "n < 2", "false"),
    { ...field(text, "operator", "<"), options: ["<", ">"] },
    { ...field(text, "choice", "get"), options: ["get", "post"] },
  ];
  for (const [id, value] of [
    ["../a.ts", "2"], ["2", "2 + run()"], ["2", "1__2"], ["2", "NaN"], ["2", "3 "],
    ["false", "true || evil()"], ["<", "==="], ["n < 2", "yes"], ["get", "delete"],
  ] as const) {
    assert.throws(() => patch(files, fields, [{ id, value }]));
  }
  const edit = { id: "get", value: "post" };
  assert.throws(() => patch(files, fields, [edit, edit]));
  assert.throws(() => patch(files, fields, [{ id: "2", value: 3 as unknown as string }]));
  assert.equal(patch(files, fields, [edit]).get("app.ts"), text.replace("get", "post"));
});

test("rejects stale spans, ambiguous overlaps and invalid resulting syntax", () => {
  const source = "if (n > 0x1.toString()) run();";
  const files: Files = new Map([["app.ts", source]]);
  const numeric = field(source, "number", "0x1");
  const edit = { id: numeric.id, value: "1" };
  assert.throws(() => patch(files, [numeric], [edit]), /syntax/i);
  assert.throws(() => patch(files, [{ ...numeric, value: "3" }], [{ ...edit, value: "0x2" }]));
  const a = field(source, "invert", "n > 0x1", "false");
  const b = field(source, "invert", "0x1.toString()", "false");
  assert.throws(() => patch(files, [a, b], [a, b].map(({ id }) => ({ id, value: "true" }))), /overlap/i);
  assert.throws(() => patch(files, [numeric, { ...numeric, id: "dup" }],
    [edit, { id: "dup", value: "0x2" }]), /overlap/i);
});

test("checks every changed file, including nested JSX files, before returning a batch", () => {
  const files: Files = new Map([["app.ts", "const x = false;"], ["src/view.jsx", "const el = <A n={0x1.toString()} />;"]]);
  const fields = [
    field(files.get("app.ts")!, "boolean", "false"),
    field(files.get("src/view.jsx")!, "number", "0x1", "0x1", "src/view.jsx"),
  ];
  const edits = [{ id: "false", value: "true" }, { id: "0x1", value: "1" }];
  assert.throws(() => patch(files, fields, edits), /syntax.*view\.jsx/i);
  assert.throws(() => patch(files, [...fields, fields[0]!], edits), /ambiguous/i);
});

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "decodegraph-sync-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const before: Files = new Map([["a.ts", "a();"], ["b.js", "b();"]]);
  for (const [file, text] of before) await fs.writeFile(join(root, file), text);
  return { root, before };
}

test("commit preserves permissions and leaves unrelated files untouched", async t => {
  const { root, before } = await fixture(t);
  const file = join(root, "a.ts");
  await fs.chmod(file, 0o751);
  const other = await fs.stat(join(root, "b.js"));
  await commit(root, before, new Map([["a.ts", "c();"]]));
  assert.equal(await fs.readFile(file, "utf8"), "c();");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o751);
  assert.equal((await fs.stat(join(root, "b.js"))).ino, other.ino);
  assert.deepEqual((await fs.readdir(root)).sort(), ["a.ts", "b.js"]);
});

test("commit refuses unindexed, escaping, symlinked and stale targets", async t => {
  const { root, before } = await fixture(t);
  await fs.symlink("a.ts", join(root, "link.ts"));
  await fs.symlink(".", join(root, "dir"), "dir");
  for (const file of ["link.ts", "dir/a.ts", join(root, "a.ts"), `../${basename(root)}/a.ts`]) {
    await assert.rejects(commit(root, new Map([[file, "a();"]]), new Map([[file, "c();"]])));
  }
  await assert.rejects(commit(root, new Map(), new Map([["a.ts", "c();"]])));
  await fs.writeFile(join(root, "b.js"), "external();");
  await assert.rejects(commit(root, before, new Map([["a.ts", "c();"], ["b.js", "d();"]])));
  assert.equal(await fs.readFile(join(root, "a.ts"), "utf8"), "a();");
  assert.equal(await fs.readFile(join(root, "b.js"), "utf8"), "external();");
  assert.deepEqual((await fs.readdir(root)).sort(), ["a.ts", "b.js", "dir", "link.ts"]);
});

test("a failed second rename rolls back the first replacement and cleans temporary files", async t => {
  const { root, before } = await fixture(t);
  const rename = fs.rename;
  let calls = 0;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (++calls === 2) throw new Error("interrupted");
    return rename(...args);
  });
  await assert.rejects(commit(root, before, new Map([["a.ts", "c();"], ["b.js", "d();"]])), /interrupted/);
  assert.ok(calls >= 3);
  for (const [file, text] of before) assert.equal(await fs.readFile(join(root, file), "utf8"), text);
  assert.deepEqual((await fs.readdir(root)).sort(), ["a.ts", "b.js"]);
});

test("rechecks disk contents before each rename and preserves a concurrent edit", async t => {
  const { root, before } = await fixture(t);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (basename(String(args[1])) === "a.ts") await fs.writeFile(join(root, "b.js"), "external();");
  });
  await assert.rejects(commit(root, before, new Map([["a.ts", "c();"], ["b.js", "d();"]])), /changed on disk/);
  assert.equal(await fs.readFile(join(root, "a.ts"), "utf8"), "a();");
  assert.equal(await fs.readFile(join(root, "b.js"), "utf8"), "external();");
  assert.deepEqual((await fs.readdir(root)).sort(), ["a.ts", "b.js"]);
});
