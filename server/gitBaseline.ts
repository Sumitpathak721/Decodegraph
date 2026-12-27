import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { devNull } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const maxBytes = 32 * 1024 * 1024;

// Only inspect local objects. Never ask Git to examine working files, run
// conversions, refresh its index or fetch missing objects in a partial clone.
async function git(root: string, args: string[], input?: string) {
  const job = run("git", ["--no-pager", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, ...args], {
    cwd: root, encoding: "buffer", timeout: 10_000, maxBuffer: maxBytes, windowsHide: true,
    env: {
      PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
      NoDefaultCurrentDirectoryInExePath: "1",
      SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
      GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    },
  });
  // A failed command can close its pipe before the entire batch is sent.
  job.child.stdin?.on("error", () => job.child.kill()).end(input);
  return (await job).stdout;
}

export async function gitHead(root: string) {
  const result = await git(root, ["rev-parse", "--is-inside-work-tree", "--verify", "HEAD^{commit}"]).catch(() => undefined);
  return result && /^true\n([a-f0-9]{40}(?:[a-f0-9]{24})?)\n$/.exec(result.toString())?.[1];
}

export function blobId(text: string, hashLength: number) {
  return createHash(hashLength === 64 ? "sha256" : "sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
}

async function readBlobs(root: string, ids: string[], maxFile: number) {
  const blobs = new Map<string, Buffer>();
  if (!ids.length) return blobs;
  const sizes = await git(root, ["cat-file", "--batch-check"], ids.join("\n") + "\n");
  let remaining = maxBytes;
  const wanted = new Map<string, number>();
  for (const [i, line] of sizes.toString().trimEnd().split("\n").entries()) {
    const [id, type, bytes] = line.split(" ");
    const size = Number(bytes);
    if (id !== ids[i] || type !== "blob" || !Number.isSafeInteger(size) || size < 0) throw new Error("Unavailable Git blob");
    if (size > maxFile || size + line.length + 2 > remaining) continue;
    remaining -= size + line.length + 2;
    wanted.set(id, size);
  }
  if (!wanted.size) return blobs;
  const data = await git(root, ["cat-file", "--batch"], [...wanted.keys()].join("\n") + "\n");
  let offset = 0;
  for (const [id, size] of wanted) {
    const header = `${id} blob ${size}\n`;
    const start = offset + header.length;
    if (data.toString("ascii", offset, start) !== header || data[start + size] !== 10) throw new Error("Invalid Git batch");
    blobs.set(id, data.subarray(start, start + size));
    offset = start + size + 1;
  }
  return blobs;
}

// Only differing scanned paths: undefined = new, null = too large for a
// line comparison. The verified commit pins the tree even if HEAD moves.
export async function gitBaseline(root: string, head: string, files: ReadonlyMap<string, string>,
  workingId: (path: string, text: string) => string, maxFile: number) {
  const tree = await git(root, ["ls-tree", "-rz", head, "--", "."]);
  const tracked = new Map<string, string>();
  const entries = /(?:^|\0)100[0-7]{3} blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)/g;
  for (const [, id, path] of tree.toString().matchAll(entries)) {
    if (files.has(path)) tracked.set(path, id);
  }
  const changed = new Map<string, string | undefined>();
  const ids = new Set<string>();
  for (const [path, text] of files) {
    const id = tracked.get(path);
    if (id && workingId(path, text) === id) continue;
    // Ignore checkout-only line endings without invoking a Git clean filter.
    if (id && text.includes("\r\n") && blobId(text.replaceAll("\r\n", "\n"), head.length) === id) continue;
    changed.set(path, id);
    if (id) ids.add(id);
  }
  const blobs = await readBlobs(root, [...ids], maxFile);
  const baseline = new Map<string, Buffer | null | undefined>();
  for (const [path, id] of changed) baseline.set(path, id ? blobs.get(id) ?? null : undefined);
  return baseline;
}
