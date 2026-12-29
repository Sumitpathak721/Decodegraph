import { posix } from "node:path";
import { buildName, cmakeCommands, maxCommands, relativePath } from "./buildCmake.js";
import { msbuildProject as project, readXml } from "./xml.js";
const cmake = /(?:^|[/\\])CMakeLists\.txt$|\.cmake$/i;
const solution = /\.sln$/i;
export function buildFile(file) {
    return cmake.test(file) || project.test(file) || solution.test(file);
}
function dotnetCommands(file, text, diagnostics) {
    const commands = [];
    let truncated = false;
    function record(label, source, value = "") {
        if (commands.length >= maxCommands) {
            if (!truncated)
                diagnostics.push(`${file}: Build diagram limit reached; some declarations omitted.`);
            truncated = true;
            return;
        }
        const command = { label, source };
        const nuget = label === "PackageReference";
        if (nuget ? buildName(value) : project.test(value) && relativePath(value)) {
            command.relation = { kind: nuget ? "nuget" : "project", label, names: [value] };
            command.label += ` · ${posix.basename(value.replaceAll("\\", "/"))}`;
        }
        commands.push(command);
    }
    if (solution.test(file)) {
        let previous = 0, line = 1;
        const entry = /^[ \t\ufeff]*Project\("[^"\r\n]+"\)\s*=\s*"[^"\r\n]*",\s*"([^"\r\n]+)"[^\r\n]*/gim;
        for (const match of text.matchAll(entry)) {
            if (project.test(match[1]) && relativePath(match[1])) {
                line += text.slice(previous, match.index).split("\n").length - 1;
                previous = match.index;
                record("Solution project", { file, start: match.index, end: match.index + match[0].length, line }, match[1]);
            }
        }
        return commands;
    }
    const valid = readXml(file, text, diagnostics, (tag, source, parent) => {
        if (!parent) {
            if (tag.local !== "Project")
                throw new Error("Not an MSBuild project");
            record("Project", source);
            commands[0].sources = [];
        }
        else if (parent === "ItemGroup" && ["Compile", "ClCompile", "ClInclude"].includes(tag.local)) {
            const include = tag.attributes.Include?.value;
            if (include && relativePath(include) && commands[0].sources.length < maxCommands)
                commands[0].sources.push(include);
        }
        else if (parent === "ItemGroup" && (tag.local === "ProjectReference" || tag.local === "PackageReference")) {
            const include = tag.attributes.Include?.value;
            if (include)
                record(tag.local, source, include);
        }
        return tag.local;
    });
    return valid ? commands : [];
}
// Across the entire snapshot, in addition to the parser's per-file limits.
// Each command adds at most one drilldown step and one sequential edge.
const limits = { commands: 8000, nodes: 3000, edges: 6000, diagnostics: 32 };
export function buildGraph(files, diagnostics, overviewOnly = false, semantic) {
    const overview = {
        id: "build:overview", name: "Build dependencies (declared, not verified)", kind: "architecture", steps: [], edges: [],
    };
    const flows = [overview];
    const nodes = new Map();
    const modules = new Map();
    const hints = new Map();
    const uses = new Map();
    const pending = [];
    const targetFiles = new Map();
    const extensions = [];
    const notes = [];
    let commandsLeft = limits.commands, referencesLeft = limits.edges, truncated = false;
    function connect(flow, from, to, source, label) {
        if (flow === overview && flow.edges.length >= limits.edges) {
            truncated = true;
            return;
        }
        flow.edges.push({ id: `build:edge:${flow.edges.length}:${flow.id}`, from: from.id, to: to.id, source, label });
    }
    function node(key, label, source, kind = "action") {
        const existing = nodes.get(key);
        if (existing)
            return existing;
        if (nodes.size >= limits.nodes) {
            truncated = true;
            return;
        }
        const scope = { language: cmake.test(source.file) ? "cmake" : "dotnet", module: source.file, containers: [], wrappers: [] };
        const step = { id: `build:node:${nodes.size}`, label, kind, source, scope, fields: [] };
        nodes.set(key, step);
        overview.steps.push(step);
        return step;
    }
    // The first node is the default focus. Keep all other files in snapshot order.
    const inputs = [...files.keys()].filter(buildFile);
    const isRoot = (file) => /^CMakeLists\.txt$/i.test(file);
    inputs.sort((a, b) => Number(isRoot(b)) - Number(isRoot(a)));
    // Index declarations before links: references may precede a target or be
    // located in another file. Resolution never consults the host filesystem.
    for (const file of inputs) {
        if (!commandsLeft || !referencesLeft || nodes.size >= limits.nodes) {
            truncated = true;
            break;
        }
        const text = files.get(file);
        const commands = cmake.test(file) ? cmakeCommands(file, text, notes) : dotnetCommands(file, text, notes);
        if (notes.length >= limits.diagnostics) {
            notes.length = limits.diagnostics - 1;
            truncated = true;
        }
        if (!commands.length)
            continue;
        if (commands.length > commandsLeft) {
            commands.length = commandsLeft;
            truncated = true;
        }
        commandsLeft -= commands.length;
        const root = node(`file:${file}`, file, commands[0].source, "entry");
        if (!root)
            break;
        let flow;
        if (!overviewOnly) {
            root.opens = `build:file:${file}`;
            flow = { id: root.opens, name: `${file} · Declaration order`, kind: "logic", scope: root.scope, steps: [], edges: [] };
            flows.push(flow);
        }
        if (/\.cmake$/i.test(file)) {
            const name = posix.basename(file);
            modules.set(name, modules.has(name) ? undefined : root);
        }
        for (const command of commands) {
            const { label, source, target, targetDeclaration, relation } = command;
            let step;
            if (flow) {
                step = {
                    id: `build:command:${flow.steps.length}:${flow.id}`, source, label, fields: [], scope: flow.scope,
                    kind: /^(?:if|elseif|while|foreach)$/.test(label) ? "decision" : "action",
                };
                const previous = flow.steps.at(-1);
                if (previous)
                    connect(flow, previous, step, source);
                flow.steps.push(step);
            }
            if (semantic && command.sources) {
                const name = target ?? posix.basename(file);
                const paths = command.sources.map(path => posix.join(posix.dirname(file), path.replaceAll("\\", "/")));
                if (target && !targetDeclaration && cmake.test(file)) {
                    extensions.push({ source, target, paths, step });
                }
                else {
                    if (target && cmake.test(file))
                        targetFiles.set(target, targetFiles.has(target) ? undefined : file);
                    const symbolId = semantic.target(source, name, paths);
                    if (step)
                        step.symbolId = symbolId;
                }
            }
            if (target && targetDeclaration === "explicit") {
                const declared = node(`target:${target}`, target, source);
                if (!declared)
                    continue;
                if (flow)
                    declared.opens ??= flow.id;
                connect(overview, root, declared, source, "declared target");
            }
            else if (target) {
                const index = targetDeclaration === "hint" ? hints : uses;
                const candidates = index.get(target);
                if (!candidates)
                    index.set(target, new Map([[root, source]]));
                else if (!candidates.has(root))
                    candidates.set(root, source);
            }
            // Bound pending fan-out before retaining names for cross-file resolution.
            if (relation) {
                if (relation.names.length > referencesLeft) {
                    relation.names.length = referencesLeft;
                    truncated = true;
                }
                referencesLeft -= relation.names.length;
            }
            if (relation?.kind === "package" || relation?.kind === "nuget") {
                for (const name of relation.names)
                    node(`${relation.kind}:${name.toLowerCase()}`, name, source);
            }
            if (relation)
                pending.push({ root, command, step });
        }
    }
    // target_sources may live in another subdirectory, before or after the
    // declaration in scan order. Never merge unrelated same-name projects.
    for (const { source, target, paths, step } of extensions) {
        const manifest = targetFiles.get(target);
        if (!manifest)
            continue;
        const symbolId = semantic.target(source, target, paths, manifest);
        if (step)
            step.symbolId = symbolId;
    }
    function resolve(kind, name, source) {
        if (kind === "package" || kind === "nuget")
            return nodes.get(`${kind}:${name.toLowerCase()}`);
        if (kind === "target") {
            const existing = nodes.get(`target:${name}`) ?? nodes.get(`package:${name.toLowerCase()}`);
            if (existing)
                return existing;
            const target = node(`target:${name}`, name, source, "unknown");
            // A namespace alone does not establish that a package exports the target.
            const provider = nodes.get(`package:${name.split("::", 1)[0].toLowerCase()}`);
            if (target && provider)
                connect(overview, target, provider, source, "namespace match (unverified)");
            return target;
        }
        let path = name.replaceAll("\\", "/");
        const module = kind === "include" && !path.includes("/") && !/\.cmake$/i.test(path);
        if (module)
            path += ".cmake";
        if (kind === "subdirectory")
            path = posix.join(path, "CMakeLists.txt");
        const key = posix.join(posix.dirname(source.file), path);
        return nodes.get(`file:${key}`) ?? (module ? modules.get(path) : undefined)
            ?? node(`${kind}:${key}`, posix.basename(name.replaceAll("\\", "/")), source, "unknown");
    }
    // Explicit declarations win, then MY_TARGET_NAME, then uses alone. Keep
    // every file at the winning level so projectFlows can detect ambiguity.
    for (const [target, candidates] of [...hints, ...uses]) {
        const key = `target:${target}`;
        if (nodes.has(key))
            continue;
        const owner = node(key, target, candidates.values().next().value, "unknown");
        if (!owner)
            continue;
        for (const [root, source] of candidates) {
            if (candidates.size === 1 && root.opens)
                owner.opens = root.opens;
            connect(overview, root, owner, source, "referenced target");
        }
    }
    for (const { root, command: { target, relation, source }, step } of pending) {
        if (!relation)
            continue;
        const from = target ? nodes.get(`target:${target}`) : root;
        if (!from)
            continue;
        for (const name of relation.names) {
            const to = resolve(relation.kind, name, source);
            if (!to)
                continue;
            connect(overview, from, to, source, `declared ${relation.label}`);
            if (step && relation.names.length === 1 && to.opens && to.opens !== root.opens)
                step.opens = to.opens;
        }
    }
    if (truncated)
        notes.push("Build diagram limit reached; some declarations or diagnostics omitted.");
    diagnostics.push(...notes);
    return overview.steps.length ? flows : [];
}
