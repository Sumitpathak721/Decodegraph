import { sensitiveName, sourceTarget } from "../shared.js";
import { children, classes } from "./grammar.js";
import { pythonFile } from "./extensions.js";
import { source } from "./extraLogic.js";
import { plainText } from "./plainText.js";
function literal(node) {
    if (!node || !["string", "string_literal"].includes(node.type))
        return;
    return /^(["'])([^\\\r\n]{1,160})\1$/u.exec(node.text)?.[2];
}
function words(name) {
    return plainText(name.replace(/^cmd_/, "").replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2"));
}
// Inspect validated syntax, not matches in comments or example strings.
export function collectBindings(file, root, emit, localBindings) {
    const python = pythonFile.test(file);
    if (!python && !/\.java$/i.test(file))
        return;
    const locals = new Map();
    function resolve(callback, handler) {
        const member = callback.text !== handler;
        for (let scope = callback.parent; scope; scope = scope.parent) {
            if (scope.type === "lambda" || scope.type === "object_creation_expression")
                return;
            if (member ? !classes.includes(scope.type) : !["function_definition", "module"].includes(scope.type))
                continue;
            if (scope.type === "function_definition") {
                if (!locals.has(scope.id))
                    locals.set(scope.id, localBindings(scope));
                if (locals.get(scope.id).has(handler))
                    return;
            }
            const body = scope.childForFieldName("body") ?? scope;
            const defs = children(body).map(n => n.childForFieldName("definition") ?? n)
                .filter(n => (n.type === "function_definition" || n.type === "method_declaration")
                && n.childForFieldName("name")?.text === handler);
            if (defs.length === 1)
                return source(file, defs[0]);
            if (member || defs.length)
                return;
        }
    }
    const types = python ? ["call", "decorator"] : ["method_invocation", "annotation", "marker_annotation"];
    for (const node of root.descendantsOfType(types)) {
        if (!node)
            continue;
        const site = source(file, node);
        if (node.type === "decorator" || node.type.endsWith("annotation")) {
            const fn = python ? node.parent?.childForFieldName("definition") : node.parent?.parent;
            const handler = fn?.childForFieldName("name")?.text;
            if (!fn || !handler || !["function_definition", "method_declaration"].includes(fn.type))
                continue;
            const expr = python ? node.firstNamedChild : node;
            const name = (python ? expr?.childForFieldName("function") ?? expr : node.childForFieldName("name"))?.text.split(".").at(-1);
            const target = source(file, fn);
            if (python && name === "command") {
                const args = expr?.childForFieldName("arguments");
                const en = args && children(args).find(n => n.childForFieldName("name")?.text === "en");
                const phrase = literal(en?.childForFieldName("value")?.firstNamedChild ?? args?.firstNamedChild);
                const title = (phrase && plainText(phrase)) || words(handler);
                if (title)
                    emit({ group: en ? "Voice commands" : "Commands", title, source: site, handler, target });
            }
            else if (name && (python ? /^(?:route|get|post|put|patch|delete)$/.test(name) && expr?.type === "call"
                : /^(?:Get|Post|Put|Delete|Patch|Request)Mapping$/.test(name))) {
                const title = words(handler);
                if (title)
                    emit({ group: "Web requests", title, source: site, handler, target });
            }
            continue;
        }
        const callee = node.childForFieldName(python ? "function" : "name");
        const args = node.childForFieldName("arguments");
        if (!callee || !args)
            continue;
        const name = callee.text.split(".").at(-1);
        const values = children(args);
        if (python && callee.text === "input") {
            emit({ group: "Console", title: "Enter text", source: site });
            continue;
        }
        let title, callback;
        let group = "Interface";
        if (python && /^(?:Button|Checkbutton|Radiobutton|add_command)$/.test(name)) {
            const keyword = (key) => values.find(n => n.childForFieldName("name")?.text === key)?.childForFieldName("value");
            callback = keyword("command");
            const label = literal(keyword("text") ?? keyword("label"));
            if (label)
                title = plainText(label);
        }
        else if (python && name === "bind") {
            const key = /^<([\w-]+)>$/.exec(literal(values[0]) ?? "")?.[1];
            if (!key)
                continue;
            group = "Shortcuts";
            title = plainText(key.replaceAll("-", " + "));
            callback = values[1];
        }
        else if (python && /\.(?:clicked|triggered|pressed|returnPressed)\.connect$/.test(callee.text)) {
            callback = values[0];
            title = words(callee.text.split(".").at(-3) ?? "");
        }
        else if (!python && /^(?:addActionListener|setOnAction|setOnClickListener)$/.test(name)) {
            const widget = node.childForFieldName("object")?.text.split(".").at(-1);
            title = widget && words(widget);
            callback = values[0];
        }
        else
            continue;
        if (!callback)
            continue;
        if (callback.text === "None" || callback.text === "null")
            continue;
        const handler = (python ? /^(?:self\.)?([a-zA-Z_]\w*)$/ : /^this::([a-zA-Z_]\w*)$/).exec(callback.text)?.[1];
        title ||= handler && words(handler);
        if (title)
            emit({ group, title, source: site, handler, target: handler ? resolve(callback, handler) : undefined });
    }
}
// A prompt inside a script is not a call to the whole script. Start at the
// enclosing statement and follow only its reachable successors.
function continuation(candidates, site) {
    const match = sourceTarget(candidates.map(f => ({ ...f,
        steps: f.steps.filter(s => s.kind !== "entry" && !(s.kind === "result" && s.label === "End")) })), site);
    if (!match || match.step.kind === "entry" || match.step.source.start > site.start || match.step.source.end < site.end)
        return;
    const step = match.step;
    const flow = candidates.find(f => f.id === match.flow.id);
    const ids = new Set([step.id]);
    for (const id of ids) {
        if (ids.size > 32)
            return { ...flow, steps: [step], edges: [] };
        for (const e of flow.edges)
            if (e.from === id)
                ids.add(e.to);
    }
    return { ...flow, steps: [step, ...flow.steps.filter(s => s !== step && ids.has(s.id))],
        edges: flow.edges.filter(e => ids.has(e.from)) };
}
// A trace owns its IDs but not editable fields. Reuse the parser's actual
// control-flow edges, including branches, rather than sequencing source lines.
export function userActions(bindings, logic) {
    const files = new Map();
    for (const flow of logic) {
        const file = flow.steps[0]?.source.file;
        if (!file)
            continue;
        if (!files.has(file))
            files.set(file, []);
        files.get(file).push(flow);
    }
    const actions = [];
    for (const binding of bindings) {
        const { group, title, source: site, handler, target, owner } = binding;
        if (!title || sensitiveName.test(title) || (handler && sensitiveName.test(handler)))
            continue;
        const file = target?.file ?? (/\.xaml$/i.test(site.file) ? `${site.file}.cs` : site.file);
        const candidates = files.get(file) ?? [];
        const matches = !handler && !target ? [] : candidates.filter(f => {
            const entry = f.steps[0];
            if (target)
                return entry.source.start === target.start && entry.source.end === target.end;
            if (f.scope?.language === "python" || f.scope?.language === "java")
                return false;
            if (owner !== undefined && (f.scope?.containers.at(-1) ?? "") !== owner)
                return false;
            return handler && entry.label.split(".").at(-1) === handler;
        });
        const input = group === "Console" || binding.input;
        const flow = input ? continuation(candidates, site) : matches.length === 1 ? matches[0] : undefined;
        const id = `command:action:${site.file}:${site.start}`;
        const action = group === "Voice commands" ? `You say “${title}”.` : group === "Shortcuts" ? `You press ${title}.`
            : group === "Console" ? `${title}.` : `You choose “${title}”.`;
        const trace = { id, name: title, kind: "journey", entrances: [[group]], edges: [],
            steps: [{ id: `${id}:start`, kind: "entry", label: action, source: site, fields: [] }] };
        const result = !flow ? "The next interaction could not be traced."
            : input ? "The program reads the input." : "The linked handler receives the action.";
        if (flow) {
            const key = (step) => `${id}:${step}`;
            const entry = flow.steps[0];
            trace.edges.push({ id: `${id}:handles`, from: trace.steps[0].id, to: key(entry.id), label: input ? "input" : "handles" });
            const compact = flow.steps.length > 32 || flow.edges.length > 64;
            for (const step of compact ? [entry] : flow.steps) {
                const isHandler = !input && step === entry;
                trace.steps.push({ id: key(step.id), source: step.source, fields: [],
                    kind: isHandler ? "action" : step.kind, label: isHandler ? `Handle with ${handler ?? entry.label}` : step.label,
                    opens: step === entry ? flow.id : step.opens });
            }
            if (!compact)
                for (const edge of flow.edges) {
                    trace.edges.push({ id: key(edge.id), from: key(edge.from), to: key(edge.to), label: edge.label, source: edge.source });
                }
        }
        else {
            trace.steps.push({ id: `${id}:end`, kind: "unknown", source: target ?? site, fields: [],
                label: handler ? `Handler: ${handler} (not resolved)` : result });
            trace.edges.push({ id: `${id}:next`, from: trace.steps[0].id, to: trace.steps[1].id });
        }
        actions.push({ id, title, action, trace, partial: true, paths: [{ steps: [], result, status: flow ? "neutral" : "unknown" }] });
    }
    return actions;
}
