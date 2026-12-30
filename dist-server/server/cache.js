import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
const maxEntry = 8 * 1024 * 1024;
const maxBytes = 64 * 1024 * 1024;
const maxEntries = 128;
const lifetime = 7 * 24 * 60 * 60 * 1000;
const pending = new Map();
function digest(text) {
    return createHash("sha256").update(text).digest("hex");
}
function privateToUser(stat) {
    return stat.uid === process.geteuid?.() && (stat.mode & 0o077) === 0;
}
async function directory(projectId) {
    const uid = process.geteuid?.();
    const temp = tmpdir();
    if (uid === undefined || !isAbsolute(temp))
        return;
    const base = await fs.realpath(temp);
    // TMPDIR can point inside a checkout. Project IDs are hashes of real paths.
    for (let path = base;; path = dirname(path)) {
        if (path === process.cwd() || digest(path) === projectId)
            return;
        // Shared ancestors must prevent other users replacing our directories.
        const stat = await fs.lstat(path);
        if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0)
            || ((stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000)))
            return;
        const git = await fs.lstat(join(path, ".git")).catch(error => {
            if (error.code !== "ENOENT")
                throw error;
        });
        if (git)
            return;
        if (path === dirname(path))
            break;
    }
    const dir = join(base, `decodegraph-cache-${uid}`);
    await fs.mkdir(dir, { mode: 0o700 }).catch(error => {
        if (error.code !== "EEXIST")
            throw error;
    });
    const info = await fs.lstat(dir);
    if (!info.isDirectory() || !privateToUser(info))
        return;
    return dir;
}
function expired(stat) {
    const age = Date.now() - Math.floor(stat.mtimeMs);
    return age < 0 || age > lifetime;
}
async function read(dir, id) {
    const file = await fs.open(join(dir, `${id}.cache`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || !privateToUser(stat) || stat.nlink !== 1 || stat.size > maxEntry || expired(stat))
            return;
        const data = await file.readFile();
        if (data.length !== stat.size || data[64] !== 10)
            return;
        // Bind the checksum to the lookup key so swapped files also miss.
        const json = data.toString("utf8", 65);
        if (digest(id + json) === data.toString("utf8", 0, 64))
            return JSON.parse(json);
    }
    finally {
        await file.close();
    }
}
async function prune(dir) {
    const entries = [];
    for (const name of await fs.readdir(dir)) {
        if (!/^(?:[a-f0-9]{64}\.cache|[a-f0-9-]{36}\.tmp)$/.test(name))
            continue;
        const path = join(dir, name);
        const stat = await fs.lstat(path).catch(() => undefined);
        if (!stat?.isFile())
            continue;
        if (expired(stat) || stat.size > maxEntry)
            await fs.unlink(path).catch(() => { });
        else if (name.endsWith(".cache"))
            entries.push({ path, stat });
    }
    let bytes = 0;
    entries.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    for (const [i, { path, stat }] of entries.entries()) {
        bytes += stat.size;
        if (i >= maxEntries || bytes > maxBytes)
            await fs.unlink(path).catch(() => { });
    }
}
async function write(dir, id, value) {
    const json = JSON.stringify(value);
    if (json === undefined || Buffer.byteLength(json) + 65 > maxEntry)
        return;
    // Computation may have taken minutes. Recheck the directory before publishing.
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || !privateToUser(stat))
        return;
    const temp = join(dir, `${randomUUID()}.tmp`);
    const file = await fs.open(temp, "wx", 0o600);
    try {
        try {
            await file.writeFile(`${digest(id + json)}\n${json}`);
        }
        finally {
            await file.close();
        }
        await fs.rename(temp, join(dir, `${id}.cache`));
    }
    catch (error) {
        await fs.unlink(temp).catch(() => { });
        throw error;
    }
    await prune(dir);
}
const offset = z.int().nonnegative();
const changeRecord = z.object({
    revision: z.string(),
    delta: z.object({
        base: z.string(),
        sections: z.array(z.string()),
        addedFiles: z.array(z.string()).optional(),
        fileSections: z.array(z.tuple([z.string(), z.string()])).optional(),
        files: z.array(z.tuple([z.string(), z.array(z.tuple([offset, offset, z.enum(["added", "modified"])]))])),
        methods: z.array(z.tuple([z.string(), z.array(z.tuple([offset, offset]))])).optional(),
        manifests: z.array(z.string()).optional(),
    }),
});
// A single replaceable record per project: a previous visit to the same
// revision may have compared against a completely different starting point.
export async function changeCache(projectId, revision, delta) {
    try {
        const dir = await directory(projectId);
        if (!dir)
            return;
        const id = digest(JSON.stringify(["changes", projectId]));
        if (delta) {
            await write(dir, id, { revision, delta });
            return delta;
        }
        const saved = changeRecord.safeParse(await read(dir, id));
        if (saved.success && saved.data.revision === revision)
            return saved.data.delta;
    }
    catch { /* A private cache is optional; in-process change tracking still works. */ }
}
// Only for JSON-compatible, read-only results. Edits must always reanalyze source.
export async function cached(projectId, key, compute, valid) {
    const id = digest(JSON.stringify([1, projectId, "analysis", key]));
    const existing = pending.get(id);
    if (existing)
        return existing;
    async function load() {
        const dir = await directory(projectId).catch(() => undefined);
        if (dir) {
            try {
                const hit = await read(dir, id);
                if (hit !== undefined && valid(hit))
                    return hit;
            }
            catch { /* Missing, unreadable or invalid data is a miss. */ }
        }
        const value = await compute();
        if (dir) {
            try {
                if (valid(value))
                    await write(dir, id, value);
            }
            catch { /* The cache is optional; preserve the computed result. */ }
        }
        return value;
    }
    const result = load();
    pending.set(id, result);
    try {
        return await result;
    }
    finally {
        pending.delete(id);
    }
}
