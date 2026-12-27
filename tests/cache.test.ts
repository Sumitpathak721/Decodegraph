import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { cached } from "../server/cache.js";

const posix = { skip: !process.geteuid };

async function fixture(t: TestContext) {
  const previous = process.env.TMPDIR;
  const temp = await fs.mkdtemp(join(tmpdir(), "decodegraph-test-"));
  process.env.TMPDIR = temp;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await fs.rm(temp, { recursive: true, force: true });
  });
  return { temp, dir: join(temp, `decodegraph-cache-${process.geteuid?.()}`) };
}

test("reuses private disk results and separates arbitrary keys and projects", posix, async t => {
  const { temp, dir } = await fixture(t);
  let calls = 0;
  const key = "../../secret/\0" + "🧭".repeat(1000);
  const load = (project = "../project", input = key) =>
    cached(project, input, () => ({ calls: ++calls }), value => typeof value === "object");
  const first = await load();
  first.calls = 100;
  assert.deepEqual(await load(), { calls: 1 });
  assert.deepEqual(await fs.readdir(temp), [basename(dir)]);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  const [name] = await fs.readdir(dir);
  assert.match(name, /^[a-f0-9]{64}\.cache$/);
  const path = join(dir, name);
  assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(await fs.readFile(path, "utf8"), /secret|project/);
  await load("other");
  await load("../project", key + "v2");
  assert.equal(calls, 3);
  assert.equal((await fs.readdir(dir)).length, 3);
});

test("concurrent requests share success and failure, then retry after failure", async t => {
  await fixture(t);
  let calls = 0;
  const failure = new Error("offline");
  const load = () => cached("p", "flow", async () => {
    if (++calls === 1) throw failure;
    return calls;
  }, Number.isInteger);
  await Promise.all([assert.rejects(load(), failure), assert.rejects(load(), failure)]);
  assert.equal(calls, 1);
  assert.deepEqual(await Promise.all([load(), load(), load()]), [2, 2, 2]);
  assert.equal(calls, 2);
});

test("recomputes after corruption, expiry, unsafe permissions or failed validation", posix, async t => {
  const { dir } = await fixture(t);
  let calls = 0;
  const load = (valid: (value: unknown) => boolean = Number.isInteger) =>
    cached("p", "revision", () => ++calls, valid);
  assert.equal(await load(), 1);
  const path = join(dir, (await fs.readdir(dir))[0]);
  const original = await fs.readFile(path, "utf8");
  await fs.writeFile(path, original.slice(0, -1) + "9");
  assert.equal(await load(), 2);
  await fs.writeFile(path, "broken");
  assert.equal(await load(), 3);
  await fs.utimes(path, 1, 1);
  assert.equal(await load(), 4);
  await fs.chmod(path, 0o644);
  assert.equal(await load(), 5);
  assert.equal(await load(value => value === 6), 6);
  assert.equal(await load(), 6);
  assert.equal(await load(() => { throw new Error("invalid"); }), 7);
  assert.equal(await load(), 6);
});

test("never follows cache file or directory symlinks or uses a shared cache directory", posix, async t => {
  const { dir, temp } = await fixture(t);
  let calls = 0;
  const load = () => cached("p", "k", () => ++calls, Number.isInteger);
  assert.equal(await load(), 1);
  const path = join(dir, (await fs.readdir(dir))[0]);
  const target = join(temp, "outside");
  await fs.rename(path, target);
  const original = await fs.readFile(target);
  await fs.symlink(target, path);
  assert.equal(await load(), 2);
  assert.deepEqual(await fs.readFile(target), original);
  await fs.chmod(dir, 0o755);
  assert.equal(await load(), 3);
  assert.equal(await load(), 4);
  await fs.chmod(dir, 0o700);
  const moved = join(temp, "moved");
  await fs.rename(dir, moved);
  await fs.symlink(moved, dir);
  assert.equal(await load(), 5);
  assert.equal(await load(), 6);
  await fs.unlink(dir);
  await fs.rename(moved, dir);
  assert.equal(await load(), 2);
});

test("skips unavailable temp storage and temp paths inside a checkout", posix, async t => {
  const { temp } = await fixture(t);
  let calls = 0;
  const load = () => cached("p", "k", () => ++calls, Number.isInteger);
  await fs.mkdir(join(temp, ".git"));
  process.env.TMPDIR = join(temp, "nested");
  assert.equal(await load(), 1);
  await fs.mkdir(process.env.TMPDIR);
  assert.equal(await load(), 2);
  assert.equal(await load(), 3);
  assert.deepEqual(await fs.readdir(process.env.TMPDIR), []);
});

test("bounds entry and total sizes, skips invalid results and prunes stale files", posix, async t => {
  const { dir } = await fixture(t);
  const huge = "x".repeat(8 * 1024 * 1024);
  assert.equal(await cached("p", "k", () => huge, () => true), huge);
  assert.equal(await cached("p", "k", () => 1, () => false), 1);
  assert.deepEqual(await fs.readdir(dir), []);
  const stale = join(dir, "0".repeat(64) + ".cache");
  await fs.writeFile(stale, "old");
  await fs.utimes(stale, 1, 1);
  const earlier = new Date(Date.now() - 60_000);
  for (let i = 1; i <= 9; i++) {
    const path = join(dir, `${i}`.repeat(64) + ".cache");
    await fs.writeFile(path, "");
    await fs.truncate(path, 8 * 1024 * 1024);
    await fs.utimes(path, earlier, earlier);
  }
  assert.equal(await cached("p", "k", () => 2, Number.isInteger), 2);
  await assert.rejects(fs.stat(stale), { code: "ENOENT" });
  const files = await fs.readdir(dir);
  assert.ok(files.length <= 8);
  assert.equal(await cached("p", "k", () => 3, Number.isInteger), 2);
});
