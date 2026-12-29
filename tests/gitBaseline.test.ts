import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { openProject } from "../server/project.js";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "decodegraph-git-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (path: string, text: string | Buffer) => fs.writeFile(join(root, path), text);
  const git = async (...args: string[]) => (await promisify(execFile)("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
  ], {
    cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
  })).stdout.trim();
  const commit = async () => {
    await git("add", ".");
    await git("commit", "-qm", "fixture");
    return `git:${await git("rev-parse", "HEAD")}`;
  };
  return { root, write, git, commit };
}

test("first open compares staged, unstaged and new scanned files directly to HEAD", async t => {
  const { root, write, git, commit } = await fixture(t);
  await git("init", "-q");
  const original = "one();\ntwo();\n";
  for (const file of ["both.js", "staged.js", "restored.js", "untouched.js"]) await write(file, original);
  const base = await commit();
  for (const file of ["both.js", "staged.js", "restored.js"]) await write(file, "ONE();\ntwo();\n");
  await write("added.js", original);
  await git("add", ".");
  await write("both.js", "ONE();\nTWO();\n");
  await write("restored.js", original);
  await write("new.js", original);
  await write("ignored.js", original);
  await write(".gitignore", "ignored.js\n");
  const snapshot = await (await openProject(root))();
  assert.equal(snapshot.sourceChanges?.base, base);
  assert.deepEqual(snapshot.sourceChanges.files, [
    ["added.js", [[0, original.length, "added"]]],
    ["both.js", [[0, original.length - 1, "modified"]]],
    ["new.js", [[0, original.length, "added"]]],
    ["staged.js", [[0, 6, "modified"]]],
  ]);
});

test("commit clears unchanged source revisions and reverting clears new changes", async t => {
  const { root, write, git, commit } = await fixture(t);
  await git("init", "-q");
  await write("a.js", "first();");
  const base = await commit();
  await write("a.js", "second();");
  const project = await openProject(root);
  const dirty = await project();
  assert.equal(dirty.sourceChanges?.base, base);
  assert.equal(dirty.sourceChanges.files.length, 1);
  const next = await commit();
  const clean = await project(dirty.revision);
  assert.equal(clean.revision, dirty.revision);
  assert.equal(clean.sourceChanges?.base, next);
  assert.deepEqual(clean.sourceChanges.files, []);
  await write("a.js", "third();");
  assert.equal((await project()).sourceChanges?.files.length, 1);
  await write("a.js", "second();");
  assert.deepEqual((await project()).sourceChanges, clean.sourceChanges);
});

test("subdirectory baselines use literal relative paths and raw blobs without Git drivers or index writes", async t => {
  const { root, write, git, commit } = await fixture(t);
  await git("init", "-q");
  const sub = "app [1]";
  const file = "-a [1].js";
  await fs.mkdir(join(root, sub));
  await write(file, "outside();");
  await write(`${sub}/${file}`, "one();\ntwo();");
  const base = await commit();
  await write(`${sub}/${file}`, "one();\nsix();");
  await write(".gitattributes", "*.js filter=probe diff=probe\n");
  await git("config", "filter.probe.clean", "echo ran > ran-filter; cat");
  await git("config", "diff.probe.textconv", "echo ran > ran-diff; cat");
  await git("config", "core.fsmonitor", "echo ran > ran-monitor");
  const index = join(root, ".git", "index");
  const before = await fs.stat(index);
  const result = await (await openProject(join(root, sub)))();
  assert.equal(result.sourceChanges?.base, base);
  assert.deepEqual(result.sourceChanges.files, [[file, [[7, 13, "modified"]]]]);
  assert.equal((await fs.stat(index)).mtimeMs, before.mtimeMs);
  assert.deepEqual((await fs.readdir(root, { recursive: true })).filter(p => p.includes("ran-")), []);
});

test("oversized HEAD blobs use a bounded whole-file marker; UTF-16 blobs retain precise ranges", async t => {
  const { root, write, git, commit } = await fixture(t);
  await git("init", "-q");
  await write("large.js", "//".padEnd(512 * 1024 + 1));
  await write("run.cmd", Buffer.from("\uFEFFecho off\nexit 0\n", "utf16le"));
  await write("same.js", "one();\ntwo();\n");
  const base = await commit();
  await write("large.js", "go();");
  await write("run.cmd", Buffer.from("\uFEFFecho off\nexit 1\n", "utf16le"));
  await write("same.js", "one();\r\ntwo();\r\n");
  const snapshot = await (await openProject(root))();
  assert.equal(snapshot.sourceChanges?.base, base);
  assert.deepEqual(snapshot.sourceChanges.files, [
    ["large.js", [[0, 5, "modified"]]],
    ["run.cmd", [[9, 15, "modified"]]],
  ]);
});

test("a cached section drops its Git markers after committing a packed XML edit", async t => {
  const { root, write, git, commit } = await fixture(t);
  await git("init", "-q");
  const doc = `<Page>${" ".repeat(480 * 1024)}\n<Text/>\n</Page>`;
  for (let i = 0; i < 9; i++) await write(`${i}.xaml`, doc);
  await commit();
  await write("0.xaml", doc.replace("Text", "Button"));
  const project = await openProject(root);
  const dirty = await project(undefined, undefined, "", "watched");
  assert.equal(dirty.sourceChanges?.sections.length, 1);
  const section = dirty.sourceChanges.sections[0];
  const next = await commit();
  const clean = await project(dirty.revision, undefined, section, "watched");
  assert.equal(clean.sourceChanges?.base, next);
  assert.deepEqual(clean.sourceChanges.files, []);
  assert.deepEqual(clean.sourceChanges.sections, []);
});

test("a non-repository still compares consecutive scans", async t => {
  const { root, write } = await fixture(t);
  await write("a.js", "first();");
  const project = await openProject(root);
  const initial = await project();
  assert.equal(initial.sourceChanges, undefined);
  await write("a.js", "second();");
  const edited = await project();
  assert.equal(edited.sourceChanges?.base, initial.revision);
  assert.deepEqual(edited.sourceChanges.files, [["a.js", [[0, 9, "modified"]]]]);
});
