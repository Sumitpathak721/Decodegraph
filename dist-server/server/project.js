import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { basename, isAbsolute, join, posix, resolve } from "node:path";
import { isCallField, semanticVersion, uniqueExperiences } from "../shared.js";
import { lineChanges, statusAt } from "../lineDiff.js";
import { actionAnalysis, analyze, programFor, semanticBuilder, supportedFile, systemDiagrams } from "./analyze.js";
import { addCallFields } from "./callEdits.js";
import { cached, changeCache } from "./cache.js";
import { blobId, gitBaseline, gitHead } from "./gitBaseline.js";
import { definitions, otherLanguage } from "./grammar.js";
import { extraLanguage } from "./extraLanguages.js";
import { windowsFile } from "./windowsScripts.js";
import { scriptLanguage } from "./extensions.js";
import { msbuildProject, xmlFile } from "./xml.js";
import { configuredFlows, readCodemodel } from "./codemodel.js";
import { subsetModules } from "./semantics.js";
import { desktopExperiences } from "./desktopExperiences.js";
import { nativeExperiences } from "./nativeExperiences.js";
import { parseDom } from "./dom.js";
import { directoryFlows, partition, projectFlows } from "./sections.js";
import { commit, patch } from "./sync.js";
export class ProjectError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
const maxFile = 512 * 1024;
const maxTotal = 4 * 1024 * 1024;
const excluded = /^(node_modules|dist|build|out|coverage|vendor|generated|__generated__|storybook-static|target|venv|__pycache__|site-packages|third_party|CMakeFiles|cmake-build-.*|vcpkg_installed)$/i;
const stale = () => new ProjectError(409, "Project changed on disk. Reload before syncing.");
// Watch events can arrive after a request. Verify the indexed files and
// directory entries before reusing an index, including nested ignore rules.
async function unchanged(stamps) {
    for (let i = 0; i < stamps.length; i += 32) {
        const matches = await Promise.all(stamps.slice(i, i + 32).map(async ({ path, stat }) => {
            const now = await fs.lstat(path).catch(() => undefined);
            return now && !now.isSymbolicLink() && now.dev === stat.dev && now.ino === stat.ino
                && now.size === stat.size && now.mtimeMs === stat.mtimeMs && now.ctimeMs === stat.ctimeMs;
        }));
        if (!matches.every(Boolean))
            return false;
    }
    return true;
}
async function readText(path, limit, stamps) {
    if (await fs.realpath(path) !== path)
        throw stale();
    const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        stamps.push({ path, stat });
        if (!stat.isFile() || stat.size > limit)
            return;
        const data = await handle.readFile();
        if (stat.size !== data.length)
            throw stale();
        return decodeText(path, data, limit);
    }
    finally {
        await handle.close();
    }
}
function decodeText(path, data, limit) {
    // Keep the BOM: stripping it would invalidate both source spans and commit's byte check.
    if (isUtf8(data) && !data.includes(0))
        return data.toString("utf8");
    // Read-only Windows scripts and XML can have a UTF-16 byte order mark.
    const script = /\.(?:cmd|bat|ps1|psm1)$/i.test(path);
    if ((script || xmlFile(path)) && data.length >= 4 && data.length % 2 === 0) {
        const bom = data.readUInt16LE(0);
        if (bom === 0xfeff || bom === 0xfffe || (script && data.every((b, i) => i % 2 ? b === 0 : b > 0 && b < 128))) {
            const text = new TextDecoder(bom === 0xfffe ? "utf-16be" : "utf-16le").decode(data);
            if (Buffer.byteLength(text) <= limit && !/[\0\uFFFD\x01-\x08\x0B\x0E-\x1F]/.test(text))
                return text;
        }
    }
}
async function rulesFor(path, prefix, parent, stamps) {
    const ignore = join(path, ".gitignore");
    const stat = await fs.lstat(ignore).catch(error => {
        if (error.code !== "ENOENT")
            throw error;
    });
    if (!stat?.isFile())
        return parent;
    const text = await readText(ignore, 64 * 1024, stamps);
    if (text === undefined)
        throw new ProjectError(422, "Cannot safely read .gitignore.");
    const rules = [];
    for (const line of text.split(/\r?\n/)) {
        const raw = line.trim();
        if (!raw || raw.startsWith("#"))
            continue;
        const glob = raw.replace(/^!/, "").replace(/\/$/, "");
        if (!glob)
            continue;
        // Git treats braces and parentheses literally, without shell expansion.
        const pattern = glob.replace(/^\//, "").replace(/[{}()]/g, "\\$&");
        rules.push({
            pattern, negate: raw.startsWith("!"), directory: raw.endsWith("/"),
            ...(glob.includes("/") ? { prefix } : {}),
        });
        if (rules.length + parent.length > 512 || glob.length > 512)
            throw new ProjectError(413, "Too many or oversized ignore rules.");
    }
    return rules.reverse().concat(parent);
}
function documentText(documents, path, text) {
    const packed = documents.get(path);
    return packed ? inflateRawSync(packed.data, { maxOutputLength: maxFile }).toString("utf8") : text;
}
async function scan(root) {
    const files = new Map();
    const documents = new Map();
    const stamps = [];
    const diagnostics = [];
    let entries = 0, bytes = 0, xmlBytes = 0, xmlFiles = 0, storedBytes = 0;
    function pack(file, text) {
        const data = deflateRawSync(text, { level: 1 });
        const size = Buffer.byteLength(text);
        storedBytes += data.length - size;
        // Avoid inflating the entire XML collection just to compare Git object IDs.
        documents.set(file, { size, length: text.length, data, blob: blobId(text, 40) });
        files.set(file, "\0xml:" + createHash("sha256").update(text).digest("hex"));
    }
    const canPack = (file) => xmlFile(file) && !msbuildProject.test(file)
        && !/^(?:TabToolbars|MarkingMenus)\.xml$/i.test(posix.basename(file));
    async function walk(prefix, inherited, depth) {
        const path = resolve(root, prefix);
        if (depth > 64)
            throw new ProjectError(413, "Directory tree is too deep. Open a smaller folder.");
        if (await fs.realpath(path) !== path)
            throw stale();
        stamps.push({ path, stat: await fs.lstat(path) });
        const rules = await rulesFor(path, prefix, inherited, stamps);
        for await (const entry of await fs.opendir(path)) {
            if (++entries > 250_000)
                throw new ProjectError(413, "Too many entries. Open a smaller folder.");
            const name = entry.name;
            if (name.startsWith(".") || name.includes("\\") || entry.isSymbolicLink())
                continue;
            const directory = entry.isDirectory();
            // Some CMake projects use a tracked Build/ folder for source modules.
            if (directory && name !== "Build" && excluded.test(name))
                continue;
            const file = prefix + name;
            if (!directory && (!entry.isFile() || !supportedFile(file)
                || /(?:\.d\.[mc]?ts|\.(?:min|bundle|generated)\.[^.]+)$/i.test(name)))
                continue;
            const match = rules.find(rule => (!rule.directory || directory)
                && posix.matchesGlob(rule.prefix === undefined ? name : file.slice(rule.prefix.length), rule.pattern));
            if (match && !match.negate)
                continue;
            if (directory) {
                await walk(file + "/", rules, depth + 1);
                continue;
            }
            const text = await readText(join(root, file), maxFile, stamps);
            if (text === undefined) {
                diagnostics.push(`${file}: skipped (over 512 KiB, binary or unsupported encoding).`);
                continue;
            }
            const size = Buffer.byteLength(text);
            bytes += size;
            // Resource-heavy desktop projects can have as much XML as code.
            // Budget read-only documents separately, retaining the source cap.
            if (xmlFile(file) && !msbuildProject.test(file)) {
                xmlBytes += size;
                if (++xmlFiles > 20_000 || xmlBytes > 1024 ** 3) {
                    throw new ProjectError(413, "Open a smaller folder (up to 20,000 XML documents and 1 GiB).");
                }
                // Once sectioning is inevitable, keep only a content fingerprint in
                // the index and decompress on drilldown/diff. Menus feed the overview.
                storedBytes += size;
                if (xmlBytes > maxTotal && xmlBytes - size <= maxTotal) {
                    for (const [path, value] of files)
                        if (canPack(path))
                            pack(path, value);
                }
                if (xmlBytes > maxTotal && canPack(file))
                    pack(file, text);
                if (storedBytes > 128 * 1024 * 1024) {
                    throw new ProjectError(413, "Open a smaller folder (XML storage exceeds 128 MiB).");
                }
            }
            else if (files.size - xmlFiles >= 20_000 || bytes - xmlBytes > 128 * 1024 * 1024) {
                throw new ProjectError(413, "Open a smaller folder (up to 20,000 source files and 128 MiB).");
            }
            if (!documents.has(file))
                files.set(file, text);
        }
    }
    await walk("", [], 0);
    return { files: new Map([...files.keys()].sort().map(file => [file, files.get(file)])), documents, diagnostics, bytes, stamps };
}
function revisionFor(projectId, files, build) {
    const hash = createHash("sha256").update(projectId);
    for (const [file, text] of files)
        hash.update(file).update("\0").update(text).update("\0");
    return hash.update(JSON.stringify(build)).digest("hex");
}
function fullAnalysis(files, editable) {
    const program = programFor(files);
    const result = analyze(files, program, !editable);
    // Store each use once, keyed by workflow/step in semantic.references.
    // The semantic export projects compound updates into both node lists.
    for (const flow of result.flows)
        if (flow.kind === "logic")
            for (const step of flow.steps) {
                delete step.reads;
                delete step.writes;
            }
    if (editable)
        addCallFields(program, result.flows, result.fields);
    else {
        result.fields = [];
        for (const flow of result.flows) {
            for (const step of flow.steps)
                step.fields = [];
            for (const edge of flow.edges)
                delete edge.field;
        }
    }
    return result;
}
// Keep React analysis at section scale. Include helpers only as a complete
// set: sampling routes could make an ambiguous request appear unambiguous.
function overviewReact(files) {
    const views = new Map();
    let remaining = 512 * 1024;
    for (const [file, text] of files) {
        if (!/\.[jt]sx$/i.test(file))
            continue;
        const size = Buffer.byteLength(text);
        if (size > remaining)
            continue;
        remaining -= size;
        views.set(file, text);
        if (views.size === 60)
            break;
    }
    if (!views.size)
        return [];
    const scripts = new Map(views);
    for (const [file, text] of files) {
        if (!scriptLanguage(file) || /\.[jt]sx$/i.test(file))
            continue;
        remaining -= Buffer.byteLength(text);
        if (remaining < 0 || scripts.size === 60)
            return analyze(views).experiences ?? [];
        scripts.set(file, text);
    }
    return analyze(scripts).experiences ?? [];
}
function overviewActions(files, documents, notes) {
    const input = new Map();
    let remaining = maxTotal;
    for (const [file, text] of files) {
        if (!xmlFile(file) && !extraLanguage(file) && !windowsFile(file)
            && !["python", "java"].includes(otherLanguage(file) ?? ""))
            continue;
        remaining -= documents.get(file)?.size ?? Buffer.byteLength(text);
        if (remaining < 0 || input.size >= 500) {
            notes.push("User action scan limited to 500 files and 4 MiB. Open a smaller folder for more traces.");
            break;
        }
        input.set(file, documentText(documents, file, text));
    }
    return input.size ? actionAnalysis(input, notes).actions : [];
}
function overviewExperiences(files) {
    const pages = [];
    parseDom(files, pages);
    const candidates = [...desktopExperiences(files), ...overviewReact(files), ...pages];
    // Stable ties favor native interactions. Keep different outcomes for
    // identically named controls, but present repeated interactions only once.
    const answers = (item) => new Set(item.paths.filter(p => p.status !== "unknown").map(p => p.result)).size;
    candidates.sort((a, b) => answers(b) - answers(a));
    return uniqueExperiences(candidates, 64);
}
function validAnalysis(value) {
    const data = value;
    return !!data && Array.isArray(data.fields) && Array.isArray(data.diagnostics)
        && data.semantic?.schemaVersion === semanticVersion && Array.isArray(data.semantic.sourceUnits)
        && Array.isArray(data.semantic.modules) && Array.isArray(data.semantic.scopes)
        && Array.isArray(data.semantic.symbols) && Array.isArray(data.semantic.references)
        && Array.isArray(data.experiences) && data.experiences.every(item => item && typeof item.id === "string"
        && typeof item.title === "string" && typeof item.action === "string" && Array.isArray(item.paths)
        && item.paths.every(path => path && Array.isArray(path.steps) && typeof path.result === "string" && typeof path.status === "string"))
        && Array.isArray(data.flows) && data.flows.every(f => f && typeof f.id === "string"
        && Array.isArray(f.steps) && Array.isArray(f.edges));
}
function checkMappings(current, next, changed, edits) {
    const values = new Map(edits.map(edit => [edit.id, edit.value]));
    const invalid = () => new ProjectError(422, "An edit would change or hide a supported field. No changes written.");
    // Adding/removing one zero-argument call shifts statement IDs but must
    // preserve every unrelated value and condition in source order.
    if (edits.length === 1 && current.fields.some(field => values.has(field.id) && isCallField(field))) {
        const signature = (snapshot) => snapshot.fields
            .filter(field => changed.has(field.file) && !isCallField(field))
            .map(field => [field.kind, field.value]);
        if (JSON.stringify(signature(current)) !== JSON.stringify(signature(next)))
            throw invalid();
        return;
    }
    const remaining = new Map(next.fields.filter(field => changed.has(field.file)).map(field => [field.id, field]));
    for (const field of current.fields) {
        if (!changed.has(field.file))
            continue;
        const actual = remaining.get(field.id);
        // Inversion is an action: the newly wrapped expression starts unmodified.
        const expected = field.kind === "invert" ? "false" : values.get(field.id) ?? field.value;
        if (!actual || actual.file !== field.file || actual.kind !== field.kind || actual.value !== expected)
            throw invalid();
        remaining.delete(field.id);
    }
    if (remaining.size)
        throw invalid();
}
// This is not a full project typecheck. Compare only local assignment, argument,
// comparison and narrowing errors; dependencies and standard libs aren't loaded.
const localErrors = new Set([2322, 2345, 2365, 2367, 2531, 2532, 2533, 2678, 2769, 2820, 18047, 18048, 18049]);
function checkTypes(files, candidate, changed) {
    const typed = [...changed.keys()].filter(file => scriptLanguage(file) === "typescript");
    if (!typed.length)
        return;
    const after = programFor(candidate);
    let before;
    for (const file of typed) {
        const errors = after.getSemanticDiagnostics(after.getSourceFile(file)).filter(d => localErrors.has(d.code));
        if (!errors.length)
            continue;
        before ??= programFor(files);
        // Ignore existing problems even when a literal edit shifts their offsets.
        const existing = new Map();
        for (const { code } of before.getSemanticDiagnostics(before.getSourceFile(file))) {
            existing.set(code, (existing.get(code) ?? 0) + 1);
        }
        for (const { code } of errors) {
            const count = existing.get(code) ?? 0;
            if (!count)
                throw new ProjectError(422, `Edit introduces a TypeScript error (TS${code}). No changes written.`);
            existing.set(code, count - 1);
        }
    }
}
function changedRanges(previous, text) {
    if (previous === undefined)
        return [[0, text.length, "added"]];
    const lines = text.split("\n");
    const old = previous.split("\n").map(s => s.trim());
    const deletions = new Set();
    const changes = lineChanges(old, lines.map(s => s.trim()), deletions);
    const aligned = old.length === lines.length && !deletions.size && !changes.includes("added");
    const ranges = [];
    let offset = 0;
    lines.forEach((line, index) => {
        const status = changes[index];
        const end = offset + line.length;
        // A zero-width gap intersects enclosing declarations but not the next statement.
        if (deletions.has(index))
            ranges.push([offset, offset, "modified"]);
        if (status && line.trim()) {
            // Several statements or even classes can share one physical line.
            if (aligned && status === "modified" && /[;}]\s*\S/.test(line) && old[index] !== line.trim()) {
                const now = line.trim(), was = old[index];
                let left = 0, right = 0;
                while (left < now.length && now[left] === was[left])
                    left++;
                while (right < Math.min(now.length, was.length) - left && now.at(-1 - right) === was.at(-1 - right))
                    right++;
                const start = offset + line.length - line.trimStart().length;
                ranges.push([start + left, start + now.length - right, "modified"]);
                offset = end + 1;
                return;
            }
            const last = ranges.at(-1);
            if (last && last[2] === status && last[1] + 1 === offset)
                last[1] = end;
            else
                ranges.push([offset, end, status]);
        }
        offset = end + 1;
    });
    return ranges;
}
export async function openProject(directory, buildDir) {
    if (!isAbsolute(directory) || !(await fs.lstat(resolve(directory))).isDirectory()) {
        throw new Error("Choose an absolute, non-symlink project directory.");
    }
    const root = await fs.realpath(directory);
    const projectId = createHash("sha256").update(root).digest("hex");
    const identity = await fs.stat(root);
    async function index() {
        const { files, documents, diagnostics, bytes, stamps } = await scan(root);
        const build = buildDir ? await readCodemodel(root, buildDir, files) : { flows: [], diagnostics: [] };
        const hash = revisionFor(projectId, files, build);
        const parts = files.size > 500 || bytes > maxTotal ? partition(files, documents) : undefined;
        return { files, documents, diagnostics, bytes, build, hash, parts, stamps };
    }
    let recent;
    // Retain just the latest scanned sources. Only forward ranges, never source
    // text, and never cache a comparison as part of a revision's analysis.
    let latest;
    async function track(snapshot, files, parts, documents = new Map()) {
        // A commit can move HEAD without touching any indexed source or watch stamp.
        const head = await gitHead(root);
        if (latest?.revision !== snapshot.revision || latest.head !== head) {
            const previous = latest;
            const revision = snapshot.revision;
            async function compare() {
                const baseline = head && await gitBaseline(root, head, files, (path, text) => {
                    const packed = documents.get(path);
                    if (packed && head.length === 40)
                        return packed.blob;
                    return blobId(documentText(documents, path, text), head.length);
                }, maxFile).catch(() => undefined);
                if (!baseline && !previous)
                    return changeCache(projectId, revision);
                const changes = new Map();
                const addedFiles = [];
                const methods = [];
                for (const [path, text] of files) {
                    let before;
                    if (baseline) {
                        if (!baseline.has(path))
                            continue;
                        const blob = baseline.get(path);
                        before = blob ? decodeText(path, blob, maxFile) ?? null : blob;
                    }
                    else {
                        const value = previous.files.get(path);
                        if (value === text)
                            continue;
                        before = value === undefined ? value : documentText(previous.documents, path, value);
                    }
                    const current = documentText(documents, path, text);
                    if (before === undefined)
                        addedFiles.push(path);
                    const ranges = before === null ? [[0, current.length, "modified"]] : changedRanges(before, current);
                    if (!ranges.length)
                        continue;
                    changes.set(path, ranges);
                    // The repository overview has trace sites but no method diagrams.
                    // Whole-file changes already cover every trace site directly.
                    if (parts && typeof before === "string" && !xmlFile(path)) {
                        const spans = [];
                        definitions(new Map([[path, text]]), [], ({ node }) => {
                            const { startIndex: start, endIndex: end } = node;
                            if (statusAt(ranges, { start, end }))
                                spans.push([start, end]);
                        }, true);
                        if (spans.length)
                            methods.push([path, spans]);
                    }
                }
                const fileSections = [];
                for (const [id, part] of parts ?? []) {
                    for (const path of part.files.keys())
                        if (changes.has(path))
                            fileSections.push([path, id]);
                }
                const sections = [...new Set(fileSections.map(([, id]) => id))];
                const base = baseline ? `git:${head}` : previous.revision;
                const delta = { base, files: [...changes], sections, methods, fileSections, addedFiles };
                if (!head)
                    await changeCache(projectId, revision, delta);
                return delta;
            }
            latest = { revision, head, files, documents, delta: compare() };
        }
        const delta = await latest.delta;
        if (delta)
            snapshot.sourceChanges = delta;
        return snapshot;
    }
    let writing = false;
    let readers = 0;
    return async (revision, edits, section = "", version) => {
        if (writing || (edits && readers > 0))
            throw new ProjectError(409, "Project busy. Reload and retry.");
        if (edits)
            writing = true;
        else
            readers++;
        try {
            const stat = await fs.lstat(root);
            if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino)
                throw stale();
            // Only reuse a watched, read-only index for navigation within its
            // revision. Reload and Sync always re-read disk, even if events are lost.
            const prior = recent;
            const reusable = !edits && revision && prior && prior.version === version
                && prior.data.hash === revision && prior.until > Date.now() && await unchanged(prior.data.stamps)
                ? prior.data : undefined;
            const data = reusable ?? await index();
            const { files, diagnostics, bytes, build, hash, parts } = data;
            if (!reusable)
                recent = !edits && !buildDir && version && parts
                    ? { version, until: Date.now() + 60_000, data } : undefined;
            if (revision !== undefined && revision !== hash)
                throw stale();
            if (parts && edits)
                throw new ProjectError(422, "Repository overview and sections are read-only. Open a smaller folder to Sync.");
            const selected = section ? parts?.get(section) : undefined;
            if (section && !selected)
                throw new ProjectError(404, "Unknown project section.");
            const input = selected ? new Map([...selected.files].map(([path, text]) => [path, documentText(data.documents, path, text)])) : files;
            const byFile = new Map();
            if (parts && !selected)
                for (const [id, part] of parts)
                    for (const file of part.files.keys())
                        byFile.set(file, id);
            const compute = () => {
                if (!parts || selected)
                    return fullAnalysis(input, !parts);
                const notes = [];
                const builder = semanticBuilder(files, true);
                const system = systemDiagrams(files, notes, undefined, builder);
                const projects = projectFlows(parts, system.find(flow => flow.id === "build:overview"));
                const flows = [...projects, ...directoryFlows(parts), ...system];
                for (const flow of flows)
                    if (flow.id.startsWith("ipc:") || flow.id === "build:overview") {
                        for (const step of flow.steps)
                            step.section = byFile.get(step.source.file);
                    }
                const experiences = nativeExperiences(files, system, notes);
                const actions = overviewActions(files, data.documents, notes);
                // Section-local logic IDs are assigned on drilldown. Pin the source
                // location instead of carrying an ID from the overview's file set.
                for (const item of actions)
                    for (const step of item.trace.steps)
                        delete step.opens;
                experiences.push(...actions);
                for (const item of experiences) {
                    for (const step of item.trace?.steps ?? [])
                        step.section = byFile.get(step.source.file);
                }
                const semantic = builder.finish([], notes);
                return { flows, diagnostics: notes, fields: [], semantic, experiences: [...experiences, ...overviewExperiences(files)] };
            };
            // Only cache read-only responses. Source spans and patches always come
            // from the freshly scanned files and the current analyzer.
            const cacheKey = selected ? revisionFor(projectId, input, { flows: [], diagnostics: [] }) : hash;
            const result = edits ? compute() : await cached(projectId, `v35:${cacheKey}:${section}`, compute, validAnalysis);
            function snapshot(data, revision) {
                // Section analyses are cached by source content. Apply the current
                // configuration afterwards, without mutating the cached declarations.
                let semantic = data.semantic;
                if (semantic && build.modules) {
                    const configured = selected ? subsetModules(build.modules, new Set(semantic.sourceUnits.map(u => u.id))) : build.modules;
                    const missing = new Set(build.modules.filter(m => m.build?.origin === "configured" && !m.build.sourcesReported).map(m => m.name));
                    const modules = semantic.modules.filter(m => m.build?.system !== "cmake" || missing.has(m.name));
                    semantic = { ...semantic, modules: [...modules, ...configured] };
                }
                return {
                    ...data, semantic, project: basename(root), projectId, revision, fileCount: files.size,
                    flows: selected ? data.flows : [...data.flows, ...configuredFlows(build, semantic, data.flows, byFile)],
                    diagnostics: [...data.diagnostics, ...diagnostics, ...build.diagnostics],
                    ...(parts && { sections: [...parts.values()].map(p => p.info), section }),
                };
            }
            const current = snapshot(result, hash);
            if (!edits)
                return await track(current, files, parts, data.documents);
            let changed;
            try {
                changed = patch(files, current.fields, edits);
            }
            catch {
                throw new ProjectError(400, "Invalid, duplicate or unsupported edits. No changes written.");
            }
            if (!changed.size)
                return await track(current, files);
            // Validate and analyze the exact candidate before making any disk changes.
            const candidate = new Map([...files, ...changed]);
            let total = bytes;
            for (const [file, text] of changed) {
                const size = Buffer.byteLength(text);
                if (size > maxFile)
                    throw new ProjectError(413, "Edits exceed file size limits.");
                total += size - Buffer.byteLength(files.get(file));
            }
            if (total > maxTotal)
                throw new ProjectError(413, "Edits exceed project size limits.");
            const next = snapshot(fullAnalysis(candidate, true), revisionFor(projectId, candidate, build));
            checkMappings(current, next, changed, edits);
            checkTypes(files, candidate, changed);
            try {
                await commit(root, files, changed);
            }
            catch (error) {
                if (error instanceof AggregateError) {
                    throw new ProjectError(500, "Rollback incomplete. Check .decodegraph-*.tmp backups.");
                }
                throw new ProjectError(409, "Sync failed. Check disk changes and permissions, then reload.");
            }
            return await track(next, candidate);
        }
        finally {
            if (edits)
                writing = false;
            else
                readers--;
        }
    };
}
