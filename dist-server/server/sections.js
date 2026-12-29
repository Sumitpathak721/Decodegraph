import { createHash } from "node:crypto";
import { posix } from "node:path";
import { buildFile } from "./buildGraph.js";
import { cppFile } from "./extensions.js";
const maxFiles = 60;
const maxBytes = 512 * 1024;
const pageSize = 16;
function group(paths, key) {
    const groups = new Map();
    for (const file of paths) {
        const id = key(file);
        const existing = groups.get(id);
        if (existing)
            existing.push(file);
        else
            groups.set(id, [file]);
    }
    return groups;
}
function stem(file) {
    if (!cppFile.test(file))
        return file;
    // Match parallel include/ and src/ trees without merging unrelated subfolders.
    return file.replace(/(^|\/)(?:include|src)\//i, "$1").replace(/\.[^.]+$/, "");
}
function split(paths, files, documents) {
    const chunks = [];
    let current = new Map();
    let bytes = 0;
    function add(batch, size) {
        if (current.size && (current.size + batch.length > maxFiles || bytes + size > maxBytes)) {
            chunks.push(current);
            current = new Map();
            bytes = 0;
        }
        for (const path of batch)
            current.set(path, files.get(path));
        bytes += size;
    }
    for (const batch of group(paths, stem).values()) {
        const sizes = batch.map(path => documents?.get(path)?.size ?? Buffer.byteLength(files.get(path)));
        const total = sizes.reduce((sum, size) => sum + size, 0);
        if (total <= maxBytes && batch.length <= maxFiles)
            add(batch, total);
        else
            batch.forEach((path, i) => add([path], sizes[i]));
    }
    if (current.size)
        chunks.push(current);
    return chunks;
}
export function partition(files, documents) {
    const paths = [...files.keys()].sort();
    // A solution can span projects, and .cmake helpers don't define project roots.
    const projects = new Set(paths.filter(path => buildFile(path) && !/\.(?:cmake|sln)$/i.test(path)).map(posix.dirname));
    const loosePairs = new Map();
    const folders = group(paths, file => {
        const folder = posix.dirname(file);
        for (let dir = folder;; dir = posix.dirname(dir)) {
            if (projects.has(dir))
                return dir;
            if (dir === "." || dir === "/")
                break;
        }
        // Without a build marker, keep matching headers and sources in one folder group.
        const key = stem(file);
        if (key === file)
            return folder;
        if (!loosePairs.has(key))
            loosePairs.set(key, folder);
        return loosePairs.get(key);
    });
    const parts = new Map();
    for (const [folder, paths] of folders) {
        const chunks = split(paths, files, documents);
        const label = folder === "." ? "Project root" : folder;
        chunks.forEach((local, index) => {
            const id = createHash("sha256").update(JSON.stringify([folder, index])).digest("hex").slice(0, 20);
            const [file, text] = local.entries().next().value;
            const name = chunks.length === 1 ? label : `${label} · ${index + 1}: ${posix.basename(file)}`;
            parts.set(id, { folder, info: { id, name, count: local.size }, files: local,
                firstLength: documents?.get(file)?.length ?? text.length });
        });
    }
    return parts;
}
function summary(parts, name) {
    const file = parts[0].files.keys().next().value;
    const count = parts.reduce((sum, part) => sum + part.info.count, 0);
    return {
        label: `${name} · ${count} ${count === 1 ? "file" : "files"}`,
        source: { file, line: 1, start: 0, end: parts[0].firstLength },
    };
}
export function projectFlows(parts, build) {
    const entries = new Map(build?.steps.filter(s => s.kind === "entry").map(s => [s.source.file, s]));
    const projects = new Map();
    // Index the actual manifests, including disconnected files and files with no parsed commands.
    for (const { folder, files, info } of parts.values()) {
        for (const [file, text] of files) {
            if (!/^CMakeLists\.txt$/i.test(posix.basename(file)))
                continue;
            const entry = entries.get(file);
            const manifest = {
                id: `manifest:${file}`, label: file, kind: "entry", fields: [], section: info.id,
                source: entry?.source ?? { file, line: 1, start: 0, end: text.length }, scope: entry?.scope,
            };
            projects.set(folder, { folder, manifest, parts: [], children: new Map(), parents: 0 });
        }
    }
    if (!projects.size)
        return [];
    const byEntry = new Map();
    for (const part of parts.values()) {
        const project = projects.get(part.folder);
        if (!project)
            continue;
        project.parts.push(part);
        for (const file of part.files.keys()) {
            const entry = entries.get(file);
            if (entry)
                byEntry.set(entry.id, project);
        }
    }
    const owners = new Map();
    const edges = build?.edges ?? [];
    for (const { from, to, label, source } of edges) {
        const project = byEntry.get(from);
        if (!project)
            continue;
        if (label === "declared target" || label === "referenced target") {
            // Multiple declarations in different projects do not establish a unique owner.
            owners.set(to, owners.has(to) && owners.get(to) !== project ? undefined : project);
        }
        else if (label === "declared add_subdirectory" || label === "declared neutron_add_subdirectories") {
            const child = byEntry.get(to);
            if (!child || child === project || project.children.has(child) || source?.file !== project.manifest.source.file)
                continue;
            project.children.set(child, source);
            child.parents++;
        }
    }
    const dependencies = edges.flatMap(({ from, to, label, source }) => {
        const a = owners.get(from), b = owners.get(to);
        return a && b && a !== b && label?.startsWith("declared ") ? [{ a, b, source }] : [];
    });
    const all = [...projects.values()];
    const top = projects.get(".") ?? all.find(p => !p.parents) ?? all[0];
    const flowId = (p) => p === top ? "projects:overview" : `projects:${p.manifest.source.file}`;
    return [top, ...all.filter(p => p !== top)].map(project => {
        const root = project.manifest;
        const id = flowId(project);
        const flow = {
            id, name: root.label, scope: root.scope, kind: project === top ? "architecture" : "component",
            steps: [root], edges: [],
        };
        function connect(from, to, label, source) {
            flow.edges.push({ id: `edge:${flow.edges.length}:${id}`, from: from.id, to: to.id, label, source });
        }
        const groups = new Map();
        for (const [child, source] of project.children) {
            const step = {
                id: `child:${groups.size}:${id}`, label: posix.relative(project.folder, child.manifest.source.file),
                kind: "action", fields: [], source: child.manifest.source, scope: child.manifest.scope, opens: flowId(child),
            };
            groups.set(child, step);
            flow.steps.push(step);
            connect(root, step, "contains", source);
        }
        if (groups.size > 1) {
            // Map iteration visits newly added descendants once. Never cross back through
            // the parent, or guess which branch owns a shared subproject.
            for (const [member, group] of groups) {
                for (const child of member.children.keys()) {
                    if (child !== project && child.parents === 1 && !groups.has(child))
                        groups.set(child, group);
                }
            }
            const seen = new Set();
            for (const { a, b, source } of dependencies) {
                const from = groups.get(a), to = groups.get(b);
                if (!from || !to || from === to || seen.has(`${from.id}:${to.id}`))
                    continue;
                seen.add(`${from.id}:${to.id}`);
                connect(from, to, "depends on", source);
            }
        }
        for (const part of project.parts) {
            const { id, name } = part.info;
            const step = { id: `part:${id}`, section: id, kind: "action", fields: [], ...summary([part], name) };
            flow.steps.push(step);
            connect(root, step, "section", step.source);
        }
        return flow;
    });
}
export function directoryFlows(parts) {
    const flows = [];
    function page(items, name, id) {
        const root = { id: `${id}:root`, kind: "entry", fields: [], ...summary(items, name) };
        const kind = flows.length ? "component" : "architecture";
        const flow = { id, name, kind, steps: [root], edges: [] };
        flows.push(flow);
        // Bound the fan-out at every level, including repositories with thousands of folders.
        let width = 1;
        while (width * pageSize < items.length)
            width *= pageSize;
        for (let i = 0; i < items.length; i += width) {
            const chunk = items.slice(i, i + width);
            const first = chunk[0].info;
            const last = chunk.at(-1).info;
            const title = chunk.length === 1 ? first.name : `${first.name} … ${last.name}`;
            const step = { id: `${id}:${first.id}`, kind: "action", fields: [], ...summary(chunk, title) };
            if (chunk.length === 1)
                step.section = first.id;
            else {
                step.opens = `directory:${first.id}:${last.id}`;
                page(chunk, title, step.opens);
            }
            flow.steps.push(step);
            flow.edges.push({ id: `${step.id}:edge`, from: root.id, to: step.id, source: step.source });
        }
    }
    if (parts.size)
        page([...parts.values()], "Repository overview", "directory:overview");
    return flows;
}
