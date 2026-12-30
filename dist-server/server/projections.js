import { posix } from "node:path";
import { pythonModule } from "./extensions.js";
function groupBy(items, key) {
    const groups = new Map();
    for (const item of items) {
        const id = key(item);
        const group = groups.get(id);
        if (group)
            group.push(item);
        else
            groups.set(id, [item]);
    }
    return groups;
}
function componentId({ scope, source }) {
    if (scope?.language === "go")
        return `go(${encodeURIComponent(posix.dirname(source.file))}:${encodeURIComponent(scope.module)})`;
    // Keep file IDs for JS/TS and file-scoped fallbacks. A package or namespace
    // can span files, or share its spelling with a module in another language.
    return !scope || scope.module === source.file ? source.file : `${scope.language}(${encodeURIComponent(scope.module)})`;
}
function componentLabel({ scope, source }) {
    if (scope && scope.module !== source.file)
        return scope.module;
    return source.file.split(/[/\\]/).at(-1).replace(/\.[^.]+$/, "");
}
function summarySource(local) {
    const files = groupBy(local, step => step.source.file);
    if (files.size > 1) {
        // Each file gets a real navigation target. Edits belong in the component,
        // where each declaration has its own source and fields.
        const members = [...files.values()].map(group => group[0].source);
        return { source: members[0], members, fields: [] };
    }
    const first = local.reduce((a, b) => a.source.start <= b.source.start ? a : b);
    const end = local.reduce((last, step) => Math.max(last, step.source.end), 0);
    return { source: { ...first.source, end }, fields: local.flatMap(step => step.fields) };
}
function classGroups(local, jsMethods) {
    // Python and C# also put enclosing functions in containers. Their parsers
    // emit declarations before their locals, so check the actual enclosing span.
    const declarations = new Map();
    const members = local.filter(step => {
        const { scope, source } = step;
        if (!scope || step.kind !== "action")
            return false;
        const { language, module, containers } = scope;
        if (language === "javascript" || language === "typescript")
            return jsMethods.has(step);
        if (language === "python" || language === "csharp") {
            declarations.set(step.label, step);
            const parent = declarations.get([module, ...containers].join("."));
            if (parent && parent.source.file === source.file && parent.source.start < source.start
                && source.end <= parent.source.end)
                return false;
        }
        return containers.length > 0;
    });
    return groupBy(members, step => step.scope.containers.map(encodeURIComponent).join(":"));
}
function annotation(type) {
    if (!type)
        return "";
    // No initializers, defaults, comments or literal values in diagram labels.
    const text = /["'`]|\/[*/]/.test(type.sourceText) ? "…" : type.sourceText.replace(/\s+/g, " ");
    return `: ${text}${type.truncated ? "…" : ""}`;
}
function memberSignature(symbol, symbols) {
    const { signature } = symbol;
    const name = symbol.kind === "property" && signature
        ? `${signature.parameters.length ? "set" : "get"} ${symbol.name}` : symbol.name;
    if (!signature)
        return name + annotation(symbol.type);
    const parameters = signature.parameters.map(({ symbolId }) => {
        const param = symbols.get(symbolId);
        return param ? param.name + annotation(param.type) : "…";
    });
    return `${name}(${parameters.join(", ")})${annotation(signature.returnType)}`;
}
const attributes = new Set(["field", "property", "constant", "enumMember"]);
const declaredTypes = new Set(["class", "struct", "union", "interface", "enum", "type"]);
// Interfaces, enums and data-only types have no method bodies, so the call
// projection never sees them. Give each one with members its own class diagram.
export function projectDeclaredTypes(flows, symbols, scopes, units) {
    const byId = new Map(flows.map(flow => [flow.id, flow]));
    const projected = new Set(flows.filter(flow => flow.id.startsWith("class:")).map(flow => flow.ownerSymbolId));
    const members = groupBy([...symbols.values()].filter(s => attributes.has(s.kind) || s.kind === "method" || s.kind === "constructor"), symbol => scopes.get(symbol.scopeId)?.ownerSymbolId ?? "");
    const architecture = byId.get("architecture");
    for (const symbol of symbols.values()) {
        const owned = members.get(symbol.id);
        if (!declaredTypes.has(symbol.kind) || projected.has(symbol.id) || !owned || owned.some(m => m.bodyWorkflowId)
            || !/^[\p{L}_$]/u.test(symbol.name))
            continue;
        const span = (symbol.occurrences.find(o => o.role === "definition") ?? symbol.occurrences[0]).source;
        const unit = units.get(span.sourceUnitId);
        if (!unit || unit.language === "unknown")
            continue;
        const { language, path: file } = unit;
        const script = language === "typescript" || language === "javascript";
        const containers = [symbol.name];
        const namespaces = [];
        for (let scope = scopes.get(symbol.scopeId); scope; scope = scopes.get(scope.parentScopeId ?? "")) {
            if (!scope.ownerSymbolId)
                continue;
            const grouping = scope.kind === "namespace" || scope.kind === "package" || scope.kind === "module";
            (grouping && !script ? namespaces : containers).unshift(scope.name);
        }
        const module = namespaces.join(language === "cpp" || language === "ruby" ? "::" : ".")
            || (language === "python" ? pythonModule(file) : file);
        const scope = { language, module, containers, wrappers: [] };
        const source = { file, start: span.start, end: span.end, line: span.startLine };
        const id = componentId({ scope, source });
        let component = byId.get(`component:${id}`);
        if (!component) {
            const label = componentLabel({ scope, source });
            const used = architecture?.steps.some(step => step.label === label);
            const moduleScope = { ...scope, containers: [] };
            component = { id: `component:${id}`, kind: "component", name: `${label} Diagram`, scope: moduleScope, steps: [], edges: [], ownedCount: 0 };
            flows.push(component);
            byId.set(component.id, component);
            architecture?.steps.push({ id, kind: "action", label: used ? `${label} (${module === file ? file : language})` : label,
                scope: moduleScope, opens: component.id, source, fields: [] });
        }
        // Overloaded generic names and separate build targets can share a path.
        let key = `${encodeURIComponent(id)}:${containers.map(encodeURIComponent).join(":")}`;
        if (byId.has(`class:${key}`))
            key += `:${symbol.id}`;
        const name = containers.join(language === "cpp" ? "::" : ".");
        const flow = { id: `class:${key}`, kind: "component", name: `${name} Diagram · ${component.name.replace(/ Diagram$/, "")}`,
            scope, ownerSymbolId: symbol.id, steps: [], edges: [], ownedCount: 0 };
        flows.push(flow);
        byId.set(flow.id, flow);
        const count = component.ownedCount ?? component.steps.length;
        component.steps.splice(count, 0, { id: `type:${key}`, kind: "action", label: name, scope, symbolId: symbol.id, span,
            opens: flow.id, source, fields: [] });
        component.ownedCount = count + 1;
    }
}
// Enrich the class projection only after body ownership has been resolved.
// Never add declarations to the call graph, logic workflows or user journeys.
export function projectClassMembers(classes, symbols, scopeOwner, paths) {
    const unprojected = [...symbols.values()].filter(symbol => !symbol.bodyWorkflowId &&
        (attributes.has(symbol.kind) || symbol.kind === "method" || symbol.kind === "constructor"));
    const declarations = groupBy(unprojected, symbol => scopeOwner(symbol.scopeId) ?? "");
    for (const flow of classes) {
        const owner = flow.ownerSymbolId && symbols.get(flow.ownerSymbolId);
        const name = flow.scope?.containers.join(flow.scope.language === "cpp" ? "::" : ".");
        const originalCount = flow.ownedCount ?? flow.steps.length;
        const owned = flow.steps.slice(0, originalCount);
        const present = new Set(owned.map(step => step.symbolId));
        for (const symbol of owner ? declarations.get(owner.id) ?? [] : []) {
            if (present.has(symbol.id))
                continue;
            const span = symbol.occurrences[0].source;
            const file = paths.get(span.sourceUnitId);
            if (!file)
                continue;
            owned.push({
                id: `${flow.id}:member:${symbol.id}`, kind: "action", label: symbol.name, symbolId: symbol.id,
                scope: flow.scope, span, source: { file, start: span.start, end: span.end, line: span.startLine }, fields: [],
            });
        }
        flow.steps = owned.concat(flow.steps.slice(originalCount));
        flow.ownedCount = owned.length;
        flow.classDiagram = {
            name: name || flow.name, kind: owner ? owner.kind : "class",
            members: owned.map(step => {
                const symbol = step.symbolId ? symbols.get(step.symbolId) : undefined;
                const kind = symbol?.kind === "enumMember" ? "value" : symbol && attributes.has(symbol.kind) ? "attribute" : "method";
                return { id: step.id, kind,
                    signature: symbol && symbol.kind !== "script" ? memberSignature(symbol, symbols) : step.label };
            }),
        };
    }
}
// These are dependencies, not execution order. Only the per-function logic
// graph describes the order in which statements run.
export function projections(steps, links, entries, diagnostics, jsMethods = new Set()) {
    if (!steps.length)
        return [];
    const byId = new Map(steps.map(step => [step.id, step]));
    const modules = groupBy(steps, componentId);
    const labels = groupBy([...modules.values()], local => componentLabel(local[0]));
    const outgoing = groupBy(links, edge => edge.from);
    const architecture = {
        id: "architecture", kind: "architecture", name: "Component Diagram", steps: [], edges: [],
    };
    const components = [];
    const classes = [];
    const owner = new Map();
    // Index every class before projecting calls so that forward and cross-module
    // references use the exact same summary as local declarations.
    for (const [module, local] of modules) {
        const id = `component:${module}`;
        const first = local[0];
        const scope = first.scope && { ...first.scope, containers: [], wrappers: [] };
        let label = componentLabel(first);
        if (labels.get(label).length > 1) {
            const qualifier = scope?.language === "go" ? `go · ${posix.dirname(first.source.file)}`
                : module === first.source.file ? module : scope.language;
            label += ` (${qualifier})`;
        }
        for (const [path, methods] of classGroups(local, jsMethods)) {
            const classScope = { ...methods[0].scope, wrappers: [] };
            const name = classScope.containers.join(classScope.language === "cpp" ? "::" : ".");
            const key = `${encodeURIComponent(module)}:${path}`;
            const opens = `class:${key}`;
            const summary = {
                id: `type:${key}`, kind: "action", label: name, scope: classScope, opens, ...summarySource(methods),
            };
            for (const method of methods)
                owner.set(method.id, summary);
            classes.push({ id: opens, kind: "component", name: `${name} Diagram · ${label}`, scope: classScope,
                ...diagram(methods) });
        }
        architecture.steps.push({
            id: module, kind: "action", label, scope, opens: id, ...summarySource(local),
        });
    }
    // At class level keep every original call and its precise target. At module
    // level collapse calls between classes, leaving free functions unchanged.
    function diagram(local, summaries) {
        const node = (step) => summaries?.get(step.id) ?? step;
        const nodes = new Set(local.map(node));
        const ownedCount = nodes.size;
        const edges = [];
        const seen = new Set();
        for (const step of local) {
            const from = node(step);
            for (const edge of outgoing.get(step.id) ?? []) {
                const to = node(byId.get(edge.to));
                nodes.add(to);
                if (from.id === edge.from && to.id === edge.to)
                    edges.push(edge);
                else
                    dependency(edges, seen, edge, from.id, to.id);
            }
        }
        return { steps: [...nodes], edges, ownedCount };
    }
    function dependency(edges, seen, edge, from, to) {
        if (from === to)
            return;
        const key = JSON.stringify([from, to, edge.label]);
        if (seen.has(key))
            return;
        seen.add(key);
        edges.push({ ...edge, from, to });
    }
    for (const { id, label, scope, opens } of architecture.steps) {
        components.push({ id: opens, kind: "component", name: `${label} Diagram`, scope,
            ...diagram(modules.get(id), owner) });
    }
    const dependencies = new Set();
    for (const edge of links) {
        dependency(architecture.edges, dependencies, edge, componentId(byId.get(edge.from)), componentId(byId.get(edge.to)));
    }
    // Preserve explicit entry order (UI first), then independent endpoints and
    // inferred call chains. Rendering a form, wrapping a function or merely
    // declaring it is not an entry point. A rootless cycle stays in its module.
    const journeys = [];
    const called = new Set(links.map(edge => edge.to));
    const roots = new Map(entries.map(step => [step.id, step.label]));
    for (const step of steps) {
        if (step.kind === "entry" && !called.has(step.id))
            roots.set(step.id, step.label);
    }
    for (const step of steps) {
        if (roots.has(step.id) || called.has(step.id) || step.kind !== "action")
            continue;
        if (outgoing.get(step.id)?.some(edge => byId.get(edge.to).kind !== "unknown"
            && !["event", "component", "wraps"].includes(edge.label ?? ""))) {
            roots.set(step.id, `${step.label} (inferred)`);
        }
    }
    const limit = 100;
    if (roots.size > limit)
        diagnostics.push(`Showing the first ${limit} inferred entry points.`);
    for (const [root, label] of roots) {
        if (journeys.length === limit)
            break;
        const reached = new Set([root]);
        const edges = [];
        for (const id of reached) {
            for (const edge of outgoing.get(id) ?? []) {
                reached.add(edge.to);
                edges.push(edge);
            }
        }
        journeys.push({
            id: `journey:${root}`, kind: "journey", name: `User Flow Diagram · ${label}`,
            steps: [...reached].map(id => byId.get(id)), edges,
        });
    }
    for (const matches of groupBy(journeys, flow => flow.name).values()) {
        if (matches.length < 2)
            continue;
        for (const [file, flows] of groupBy(matches, flow => flow.steps[0].source.file)) {
            flows.forEach((flow, index) => {
                flow.name += ` · ${file}${flows.length > 1 ? ` #${index + 1}` : ""}`;
            });
        }
    }
    return [...journeys, architecture, ...components, ...classes];
}
