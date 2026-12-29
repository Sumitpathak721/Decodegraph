import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { z } from "zod";
import { buildName, relativePath } from "./buildCmake.js";
import { configuredId, sourceUnitId } from "./semantics.js";
const replyPath = ".cmake/api/v1/reply";
const maxTargets = 1000;
const maxRelations = 5000;
const maxSources = 100_000;
const id = z.string().min(1).max(512);
const version = z.object({ major: z.literal(2) });
const reference = z.object({
    id, name: id, jsonFile: z.string().max(255).regex(/^target-[\w.+-]+\.json$/),
    projectIndex: z.int().nonnegative().optional(),
});
// Check lengths before validating individual elements of untrusted arrays.
function list(item, limit) {
    return z.custom(v => Array.isArray(v) && v.length <= limit).pipe(z.array(item));
}
const model = z.object({
    kind: z.literal("codemodel").optional(), version: version.optional(),
    paths: z.object({ source: z.string(), build: z.string().optional() }),
    configurations: list(z.object({ name: z.string().max(128).optional(), targets: list(reference, maxTargets),
        projects: list(z.object({ name: id }), maxTargets).optional() }), 16),
});
const group = z.object({
    language: id, sourceIndexes: list(z.int().nonnegative(), maxSources).optional(),
    defines: list(z.object({ define: z.string() }), maxRelations).optional(),
    includes: list(z.object({ path: z.string() }), maxRelations).optional(),
});
const target = z.object({
    id, name: id,
    type: id.optional(),
    sources: list(z.object({ path: z.string(), isGenerated: z.boolean().optional(),
        compileGroupIndex: z.int().nonnegative().optional() }), maxSources).optional(),
    compileGroups: list(group, maxTargets).optional(),
    dependencies: list(z.object({ id }), maxRelations).optional(),
    artifacts: list(z.object({ path: z.string() }), maxTargets).optional(),
    link: z.object({
        commandFragments: list(z.object({ role: z.string(), fragment: z.string() }), maxRelations).optional(),
    }).optional(),
});
class ReplyError extends Error {
}
async function directory(base, parts) {
    for (const part of parts) {
        base = join(base, part);
        if (!(await fs.lstat(base)).isDirectory())
            throw new ReplyError("Expected a non-symlink directory.");
    }
    return base;
}
async function latestIndex(reply) {
    let latest = "", count = 0;
    for await (const { name } of await fs.opendir(reply)) {
        if (++count > 10000)
            throw new ReplyError("Reply directory entry limit exceeded.");
        if (/^index-[\w.+-]+\.json$/.test(name) && name > latest)
            latest = name;
    }
    if (!latest)
        throw new ReplyError("No reply index found. Generate a codemodel-v2 reply first.");
    return latest;
}
function reader(reply) {
    let remaining = 16 * 1024 * 1024;
    return async (name) => {
        const path = join(reply, name);
        const before = await fs.lstat(path);
        if (!before.isFile() || before.nlink !== 1 || before.size > Math.min(1024 * 1024, remaining)) {
            throw new ReplyError("Unsafe reply file or size limit exceeded.");
        }
        const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) {
                throw new ReplyError("Reply changed during import.");
            }
            // Never let a growing file turn a size check into an unbounded read.
            remaining -= stat.size;
            const bytes = Buffer.alloc(stat.size + 1);
            const { bytesRead } = await handle.read(bytes);
            if (bytesRead !== stat.size || !isUtf8(bytes))
                throw new ReplyError("Invalid or incomplete reply.");
            return JSON.parse(bytes.toString("utf8", 0, bytesRead));
        }
        finally {
            await handle.close();
        }
    };
}
function modelFile(index) {
    const entry = z.object({
        kind: z.literal("codemodel"), version,
        jsonFile: z.string().max(255).regex(/^codemodel-v2-[\w.+-]+\.json$/),
    });
    const { objects, reply } = z.object({
        objects: list(z.unknown(), 256).optional(),
        reply: z.object({ "codemodel-v2": z.unknown().optional() }).optional(),
    }).parse(index);
    for (const object of objects ?? [reply?.["codemodel-v2"]]) {
        const result = entry.safeParse(object);
        if (result.success)
            return result.data.jsonFile;
    }
    throw new ReplyError("No valid codemodel-v2 object in the latest index.");
}
// Fragments are display-only. Never treat a linker command line as a path to inspect.
function library(fragment) {
    if (fragment.length > 2048)
        return;
    const flag = /^-l:?([\w.+-]+)$/.exec(fragment);
    if (flag)
        return buildName(flag[1]) ? flag[1] : undefined;
    const value = fragment.replace(/^"([^"]+)"$/, "$1").replaceAll("\\", "/");
    if (!/^(?:[A-Za-z]:)?[\w./+][\w./+ -]*$/.test(value))
        return;
    const name = posix.basename(value);
    if (buildName(name) && /\.(?:a|lib|dll|dylib|tbd|so(?:\.\d+)*)$/i.test(name))
        return name;
}
async function presentArtifact(build, path) {
    if (!relativePath(path) || path.includes("\\"))
        return;
    const parts = path.split("/");
    if (parts.length > 32 || parts.some(part => !part || /[. ]$/.test(part)))
        return;
    const name = parts.pop();
    if (!buildName(name))
        return;
    try {
        const parent = await directory(build, parts);
        if ((await fs.lstat(join(parent, name))).isFile())
            return name;
    }
    catch {
        // A missing, inaccessible or symlinked parent cannot establish presence.
    }
}
// Never open source or include paths supplied by the reply.
function localPath(value, root) {
    if (value.length > 4096 || /[\0-\x1f]/.test(value))
        return;
    const path = value.replaceAll("\\", "/");
    const prefix = root.endsWith("/") ? root : `${root}/`;
    const local = path === root ? "." : path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (!local || local.startsWith("/") || /^[A-Za-z]:/.test(local) || local.split("/").includes(".."))
        return;
    return posix.normalize(local);
}
function membership(data, root, files) {
    const sources = data.sources ?? [];
    const indexed = new Set(), generated = new Set();
    let generatedCount = 0, unindexedCount = 0;
    const groups = (data.compileGroups ?? []).map(g => ({
        language: buildName(g.language) ? g.language : "unknown",
        sourceUnitIds: [],
        defines: [...new Set((g.defines ?? []).flatMap(({ define }) => {
                const name = define.split("=", 1)[0];
                return buildName(name) && /^[A-Za-z_]\w*$/.test(name) ? [name] : [];
            }))],
        includes: [...new Set((g.includes ?? []).flatMap(({ path }) => {
                const local = localPath(path, root);
                return local && relativePath(local) ? [local] : [];
            }))],
    }));
    const bySource = sources.map(s => s.compileGroupIndex);
    for (const [i, group] of (data.compileGroups ?? []).entries()) {
        for (const source of group.sourceIndexes ?? []) {
            if (source >= sources.length || (bySource[source] !== undefined && bySource[source] !== i)) {
                throw new ReplyError("Invalid compile group membership.");
            }
            bySource[source] = i;
        }
    }
    for (const [i, source] of sources.entries()) {
        const groupIndex = bySource[i];
        if (groupIndex !== undefined && !groups[groupIndex])
            throw new ReplyError("Invalid compile group index.");
        if (source.isGenerated)
            generatedCount++;
        const path = localPath(source.path, root);
        if (!path || !files.has(path)) {
            unindexedCount++;
            continue;
        }
        const id = sourceUnitId(path);
        indexed.add(id);
        if (source.isGenerated)
            generated.add(id);
        if (groupIndex !== undefined)
            groups[groupIndex].sourceUnitIds.push(id);
    }
    return { sourceUnitIds: [...indexed], compileGroups: groups, generatedSourceUnitIds: [...generated], generatedCount, unindexedCount };
}
// Keep build membership separate from execution edges. Resolve navigation
// against this snapshot's components, never by a class or file basename.
export function configuredFlows(build, index, flows, sections) {
    if (!build.modules)
        return build.flows;
    const paths = new Map(index.sourceUnits.map(u => [u.id, u.path]));
    const components = new Map();
    for (const step of flows.find(f => f.id === "architecture")?.steps ?? []) {
        for (const { file } of step.members ?? [step.source]) {
            if (!components.has(file))
                components.set(file, []);
            components.get(file).push(step);
        }
    }
    const targets = new Map(build.modules.flatMap(m => m.build?.origin === "configured" ? [[m.build.stepId, m]] : []));
    const details = [];
    let budget = maxRelations;
    const overview = build.flows.map(flow => ({ ...flow, steps: flow.steps.map(step => {
            const target = targets.get(step.id);
            if (!target?.sourceUnitIds.length || !budget)
                return step;
            const id = `${step.id}:sources`;
            const root = { ...step, id: `${id}:root`, kind: "entry" };
            const detail = { id, kind: "component", name: `${target.name} · Sources · ${flow.name}`, steps: [root], edges: [] };
            const limit = Math.min(budget, 150);
            outer: for (const unit of target.sourceUnitIds) {
                const file = paths.get(unit);
                const choices = components.get(file);
                for (const component of choices ?? [undefined]) {
                    if (detail.edges.length === limit) {
                        root.label += " · partial list";
                        break outer;
                    }
                    const n = detail.steps.length;
                    const label = component && choices.length > 1 ? `${file} · ${component.label}` : file;
                    const source = { file, line: 1, start: 0, end: 0 };
                    const child = `${id}:file:${n}`;
                    detail.steps.push({ id: child, kind: "action", label, source, fields: [],
                        opens: component?.opens, section: sections?.get(file) });
                    detail.edges.push({ id: `${id}:edge:${n}`, kind: "contains", from: root.id, to: child, label: "includes source" });
                    budget--;
                }
            }
            details.push(detail);
            return { ...step, opens: id };
        }) }));
    return [...overview, ...details];
}
export async function readCodemodel(root, buildDir, files = new Map()) {
    try {
        if (!isAbsolute(buildDir) || /^[/\\]{2}/.test(buildDir) || buildDir.split(/[/\\]/).includes("..")
            || (sep === "\\" && !/^[A-Za-z]:[/\\]/.test(buildDir))) {
            throw new ReplyError("Choose an absolute local build directory without traversal.");
        }
        const build = resolve(buildDir);
        const base = parse(build).root;
        const reply = await directory(base, join(build, replyPath).slice(base.length).split(sep));
        const read = reader(reply);
        const indexFile = await latestIndex(reply);
        const file = modelFile(await read(indexFile));
        const { paths, configurations } = model.parse(await read(file));
        // Compare metadata as strings only; never resolve or open paths supplied by CMake.
        if (paths.source !== root.replaceAll(sep, "/"))
            throw new ReplyError("Source directory does not match this project.");
        if (paths.build !== undefined && paths.build !== build.replaceAll(sep, "/")) {
            throw new ReplyError("Build directory does not match this reply.");
        }
        const flows = [];
        const modules = [];
        let sourceCount = 0;
        let targets = 0, relations = 0, artifacts = 0, skipped = false;
        for (const [index, config] of configurations.entries()) {
            targets += config.targets.length;
            if (targets > maxTargets)
                throw new ReplyError("Target limit exceeded.");
            const name = config.name && buildName(config.name) ? config.name : `Configuration ${index + 1}`;
            const flow = {
                id: `cmake-api:${index}`, name: `CMake · ${name} (configured, not runtime)`,
                kind: "architecture", steps: [], edges: [],
            };
            function node(label, source, kind) {
                const step = {
                    id: `${flow.id}:node:${flow.steps.length}`, label, kind, source, fields: [],
                    scope: { language: "cmake", module: source.file, containers: [], wrappers: [] },
                };
                flow.steps.push(step);
                return step;
            }
            function connect(from, to, label) {
                flow.edges.push({ id: `${flow.id}:edge:${flow.edges.length}`, from: from.id, to: to.id, source: from.source, label });
            }
            const nodes = new Map();
            const moduleId = (id) => configuredId(name, index, id);
            const libraries = new Map();
            for (const ref of config.targets) {
                if (!buildName(ref.name)) {
                    skipped = true;
                    continue;
                }
                if (nodes.has(ref.id))
                    throw new ReplyError("Duplicate target ID.");
                const metadata = [ref.jsonFile, file, indexFile].find(relativePath);
                const source = { file: metadata ? `${replyPath}/${metadata}` : replyPath, line: 1, start: 0, end: 1 };
                nodes.set(ref.id, node(ref.name, source, "action"));
            }
            for (const ref of config.targets) {
                const from = nodes.get(ref.id);
                if (!from)
                    continue;
                const data = target.parse(await read(ref.jsonFile));
                if (data.id !== ref.id || data.name !== ref.name)
                    throw new ReplyError("Mismatched target metadata.");
                sourceCount += data.sources?.length ?? 0;
                if (sourceCount > maxSources)
                    throw new ReplyError("Source entry limit exceeded.");
                const projectName = ref.projectIndex === undefined ? undefined : config.projects?.[ref.projectIndex]?.name;
                const { sourceUnitIds, ...context } = membership(data, paths.source, files);
                modules.push({ id: moduleId(ref.id), name: ref.name, kind: "target", sourceUnitIds, build: {
                        system: "cmake", origin: "configured", configuration: name, flowId: flow.id, stepId: from.id,
                        sourcesReported: data.sources !== undefined,
                        ...(data.type && buildName(data.type) && { targetType: data.type }),
                        ...(projectName && buildName(projectName) && { projectName }),
                        dependencyIds: (data.dependencies ?? []).filter(d => nodes.has(d.id)).map(d => moduleId(d.id)), ...context,
                    } });
                const fragments = data.link?.commandFragments ?? [];
                relations += (data.dependencies?.length ?? 0) + fragments.length;
                artifacts += data.artifacts?.length ?? 0;
                if (relations > maxRelations || artifacts > maxTargets)
                    throw new ReplyError("Dependency or artifact limit exceeded.");
                for (const dependency of data.dependencies ?? []) {
                    const to = nodes.get(dependency.id);
                    if (to)
                        connect(from, to, "configured dependency");
                    else
                        skipped = true;
                }
                for (const { role, fragment } of fragments) {
                    if (role !== "libraries")
                        continue;
                    const label = library(fragment);
                    if (!label)
                        continue;
                    // Equal basenames do not prove two libraries are the same.
                    const to = libraries.get(fragment) ?? node(label, from.source, "unknown");
                    libraries.set(fragment, to);
                    connect(from, to, "configured link");
                }
                for (const { path } of data.artifacts ?? []) {
                    const label = await presentArtifact(build, path);
                    if (label)
                        connect(from, node(label, from.source, "result"), "artifact present on disk");
                }
            }
            if (flow.steps.length)
                flows.push(flow);
        }
        if (!flows.length)
            throw new ReplyError("No usable configured targets.");
        const diagnostics = skipped ? ["CMake File API: Some targets or dependencies were omitted."] : [];
        if (modules.some(m => m.build?.origin === "configured" && m.build.unindexedCount)) {
            diagnostics.push("CMake File API: Some target sources are outside the indexed files. See unindexedCount per target.");
        }
        return { flows, diagnostics, modules };
    }
    catch (error) {
        const reason = error instanceof ReplyError ? error.message : "Missing, malformed or inaccessible codemodel-v2 reply.";
        return { flows: [], diagnostics: [`CMake File API: ${reason}`] };
    }
}
