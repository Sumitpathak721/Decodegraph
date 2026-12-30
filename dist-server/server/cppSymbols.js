import { children } from "./grammar.js";
const records = new Map([
    ["class_specifier", "class"], ["struct_specifier", "struct"], ["union_specifier", "union"], ["enum_specifier", "enum"],
]);
const blocks = new Set(["compound_statement", "for_statement", "for_range_loop", "if_statement",
    "while_statement", "switch_statement", "catch_clause"]);
const isClass = (kind) => kind === "class" || kind === "struct" || kind === "union";
const span = (n) => ({ start: n.startIndex, end: n.endIndex });
function qualified(node, declaration) {
    const path = [];
    while (node.type === "qualified_identifier") {
        const scope = node.childForFieldName("scope");
        let name = scope?.text ?? ""; // empty leading qualifier = global ::
        // Match Box<T>::get to the primary template, but never collapse Box<int>
        // or a partial specialization into it.
        if (scope?.type === "template_type" && declaration?.parent?.type === "template_declaration") {
            const args = children(scope.childForFieldName("arguments"));
            const params = children(declaration.parent.childForFieldName("parameters"));
            if (args.length && args.length === params.length && args.every((arg, i) => params[i].type === "type_parameter_declaration" && params[i].firstNamedChild?.text === arg.text)) {
                name = scope.childForFieldName("name").text;
            }
        }
        path.push(name);
        node = node.childForFieldName("name");
    }
    return { path, name: node.text, target: node };
}
// The operator nearest the identifier determines what is declared: *f(int)
// returns a pointer, whereas (*f)(int) is a variable holding a function pointer.
function declarator(node) {
    let fn;
    while (node?.type.endsWith("_declarator") && node.type !== "structured_binding_declarator") {
        if (node.type !== "parenthesized_declarator")
            fn = node.type === "function_declarator" ? node : undefined;
        node = node.childForFieldName("declarator") ?? children(node).find(n => n.type.endsWith("_declarator") || n.type.endsWith("identifier") || n.type === "operator_name") ?? null;
    }
    return { id: node, fn };
}
function baseType(node) {
    const type = node.childForFieldName("type");
    if (!type)
        return;
    const base = records.has(type.type) ? type.childForFieldName("name")?.text : type.text;
    const qualifiers = children(node).filter(n => n.type === "type_qualifier" && n.text !== "mutable");
    return [...qualifiers.map(n => n.text), base].filter(Boolean).join(" ");
}
function typeText(base, decl, omit) {
    if (!base)
        return;
    const suffix = decl && omit
        ? decl.text.slice(0, omit.startIndex - decl.startIndex) + decl.text.slice(omit.endIndex - decl.startIndex)
        : decl?.text;
    return [base, suffix?.trim()].filter(Boolean).join(" ");
}
function callable(node, fn, name, returnType) {
    const list = fn?.childForFieldName("parameters");
    const params = [];
    for (const param of list?.children ?? []) {
        if (!param || param.isExtra || (!param.isNamed && param.type !== "..."))
            continue;
        const d = param.childForFieldName("declarator");
        const { id } = declarator(d);
        const type = param.type === "..." ? "..." : typeText(baseType(param), d, id);
        if (!id && type === "void")
            continue;
        params.push({ ...span(param), kind: "parameter", name: id?.text ?? `$${params.length + 1}`, type });
    }
    const parts = fn ? children(fn) : [];
    const trailing = parts.find(n => n.type === "trailing_return_type")?.firstNamedChild;
    const qualifiers = parts.filter(n => ["type_qualifier", "ref_qualifier", "requires_clause"].includes(n.type));
    // Parameter names, defaults, return types and noexcept don't distinguish overloads.
    const types = params.map(p => {
        const type = (p.type ?? "?").replace(/\s+/g, " ").replace(/ ?([*&<>,()[\]]) ?/g, "$1");
        return /[*&\[]/.test(type) ? type : type.replace(/^(?:(?:const|volatile) )+/, "");
    });
    const signature = JSON.stringify([types, ...qualifiers.map(n => n.text)]);
    const body = [];
    for (const part of children(node)) {
        if (part.type === "field_initializer_list" || part.type === "try_statement")
            visit(part, body);
        if (part.type === "compound_statement")
            for (const child of children(part))
                visit(child, body);
    }
    return { ...span(node), name, kind: "function", signature, params, body,
        definition: node.type === "function_definition", returnType: trailing?.text ?? returnType };
}
function declarations(node, out) {
    const type = node.childForFieldName("type");
    const bindings = node.childrenForFieldName("declarator");
    if (type && records.has(type.type) && type.childForFieldName("body")) {
        const alias = node.type === "type_definition" ? bindings[0] : null;
        record(type, out, alias?.type === "type_identifier" ? alias.text : undefined);
    }
    const storage = children(node).filter(n => n.type === "storage_class_specifier").map(n => n.text);
    const base = baseType(node);
    for (const binding of bindings) {
        if (!binding)
            continue;
        const init = binding.type === "init_declarator";
        const d = init ? binding.childForFieldName("declarator") : binding;
        const value = (init ? binding : node).childForFieldName("value");
        const { id, fn } = declarator(d);
        if (!id)
            continue;
        const names = id.type === "structured_binding_declarator" ? children(id) : [id];
        for (const part of names) {
            const { path, name, target } = qualified(part, node);
            const internal = storage.includes("static");
            if (node.type === "type_definition") {
                if (type && records.has(type.type) && (type.childForFieldName("name")?.text ?? name) === name)
                    continue;
                out.push({ ...span(node), kind: "type", name, type: typeText(base, d, id) });
            }
            else if (target.type === "operator_cast") {
                const conversion = target.descendantsOfType("abstract_function_declarator")[0];
                if (!conversion)
                    continue;
                const result = typeText(baseType(target), target.childForFieldName("declarator"), conversion);
                out.push({ ...callable(node, conversion, `operator ${result}`, result), path });
            }
            else if (fn) {
                out.push({ ...callable(node, fn, name, typeText(base, d, fn)), path, internal });
            }
            else {
                out.push({ ...span(node), kind: "variable", name, path, internal, type: typeText(base, d, id),
                    definition: !!value || !storage.includes("extern"), write: value || node.type === "for_range_loop" ? span(target) : undefined });
            }
        }
        if (value)
            visit(value, out);
    }
    for (const value of node.childrenForFieldName("default_value"))
        if (value)
            visit(value, out);
}
function record(node, out, alias) {
    const id = node.childForFieldName("name");
    const list = node.childForFieldName("body");
    const body = [];
    if (list)
        visit(list, body);
    const label = id ? qualified(id) : { name: alias ?? `(anonymous:${node.startIndex})`, path: [] };
    const bases = children(node).filter(n => n.type === "base_class_clause").flatMap(children)
        .filter(n => n.type === "type_identifier" || n.type === "template_type").map(n => n.text);
    out.push({ ...span(node), kind: records.get(node.type), name: label.name, path: label.path, body, bases, definition: !!list });
}
function lambda(node, out) {
    const fn = callable(node, node.childForFieldName("declarator") ?? undefined, `(lambda:${node.startIndex})`);
    const captures = node.childForFieldName("captures");
    const bindings = [];
    for (const capture of captures ? children(captures) : []) {
        if (capture.type === "assignment_expression") {
            const left = capture.childForFieldName("left");
            visit(capture.childForFieldName("right"), out);
            bindings.push({ ...span(left), name: left.text, kind: "local", write: span(left) });
        }
        else
            visit(capture, out);
    }
    out.push({ ...fn, kind: "lambda", definition: true, body: bindings.concat(fn.body) });
}
function visit(node, out, mode = "read") {
    if (records.has(node.type))
        return record(node, out);
    if (blocks.has(node.type)) {
        const body = [];
        if (node.type === "for_range_loop") {
            visit(node.childForFieldName("right"), out);
            declarations(node, body);
            visit(node.childForFieldName("body"), body);
        }
        else {
            for (const child of children(node))
                visit(child, body);
        }
        out.push({ ...span(node), kind: "block", name: "", body });
        return;
    }
    switch (node.type) {
        case "namespace_definition": {
            const name = node.childForFieldName("name");
            const parts = name?.type === "nested_namespace_specifier"
                ? name.descendantsOfType("namespace_identifier").map(n => n.text) : [name?.text ?? "(anonymous)"];
            for (const part of parts) {
                const body = [];
                out.push({ ...span(node), name: part, kind: "namespace", internal: !name, definition: true, body });
                out = body;
            }
            return visit(node.childForFieldName("body"), out);
        }
        case "alias_declaration":
            out.push({ ...span(node), kind: "type", name: node.childForFieldName("name").text, type: node.childForFieldName("type")?.text });
            return;
        case "enumerator": {
            out.push({ ...span(node), name: node.childForFieldName("name").text, kind: "enumMember" });
            const value = node.childForFieldName("value");
            if (value)
                visit(value, out);
            return;
        }
        case "field_declaration":
        case "declaration":
        case "function_definition":
        case "parameter_declaration":
        case "type_definition":
            return declarations(node, out);
        case "lambda_expression": return lambda(node, out);
        case "assignment_expression":
            visit(node.childForFieldName("left"), out, node.childForFieldName("operator")?.text === "=" ? "write" : "both");
            return visit(node.childForFieldName("right"), out);
        case "update_expression": return visit(node.childForFieldName("argument"), out, "both");
        case "parenthesized_expression":
            for (const part of children(node))
                visit(part, out, mode);
            return;
        case "field_initializer": {
            const [field, ...args] = children(node);
            if (field.type === "field_identifier")
                out.push({ ...span(field), mode: "write", lookup: field.text, member: true });
            for (const arg of args)
                visit(arg, out);
            return;
        }
        case "field_expression": {
            const object = node.childForFieldName("argument");
            const field = node.childForFieldName("field");
            const self = object.type === "this" || (object.type === "parenthesized_expression"
                && object.firstNamedChild?.type === "pointer_expression" && object.firstNamedChild.childForFieldName("argument")?.type === "this");
            if (!self)
                visit(object, out);
            // Never resolve another object's field as a local (or our own field).
            if (field.type === "field_identifier") {
                const named = object.type === "identifier";
                out.push({ ...span(self || named ? node : field), mode, lookup: self || named ? field.text : undefined,
                    member: true, via: named ? object.text : undefined });
            }
            return;
        }
        case "qualified_identifier": {
            const { path, target } = qualified(node);
            if (target.type === "identifier")
                out.push({ ...span(node), mode, path, lookup: target.text });
            return;
        }
        case "identifier":
            out.push({ ...span(node), mode, lookup: node.text });
            return;
        case "preproc_ifdef":
        case "preproc_if":
        case "preproc_elif":
            for (const child of children(node)) {
                if (child.id !== node.childForFieldName("name")?.id && child.id !== node.childForFieldName("condition")?.id)
                    visit(child, out);
            }
            return;
        case "preproc_include":
        case "preproc_def":
        case "preproc_function_def":
        case "preproc_call":
        case "template_parameter_list":
        case "type_descriptor":
        case "using_declaration": return;
    }
    for (const child of children(node))
        visit(child, out);
}
function owner(b, file, scope, path) {
    let current = scope;
    for (const [i, name] of path.entries()) {
        if (!name) {
            current = { id: b.global(file), kind: "global" };
            continue;
        }
        let id = b.find(current.id, name, file);
        while (!i && !id && current.parent) {
            current = current.parent;
            if (isClass(current.kind) && name === current.name)
                break;
            id = b.find(current.id, name, file);
        }
        if (!i && isClass(current.kind) && name === current.name)
            continue;
        if (!id)
            return;
        const kind = b.kind(id);
        if (!isClass(kind) && kind !== "namespace" && kind !== "enum")
            return;
        const module = kind === "namespace" ? b.module(file, name, "namespace", current.module) : current.module;
        current = { id: b.scope(id), name, kind, parent: current, module };
    }
    return current;
}
const pending = new WeakMap();
function queue(b) {
    const existing = pending.get(b);
    if (existing)
        return existing;
    const batch = { qualified: [], prototypes: [], references: [], internal: new Map() };
    pending.set(b, batch);
    b.defer(() => {
        for (const phase of [batch.qualified, batch.prototypes, batch.references])
            for (const job of phase)
                job();
        pending.delete(b);
    });
    return batch;
}
// File-local symbols cannot enter the language-wide lookup table. Check the
// private scope only if there isn't a closer binding in the function/class.
function internalLookup(b, file, scope, name) {
    const scopes = pending.get(b)?.internal;
    if (!scopes?.size)
        return;
    for (let s = scope; s; s = s.parent) {
        if (b.find(s.id, name))
            return;
        const local = scopes.get(`${s.id}:${file}`);
        const match = local && b.find(local, name);
        if (match)
            return match;
    }
}
function emit(b, file, scope, fact) {
    if ("mode" in fact) {
        const { path, ...ref } = fact;
        const target = path && owner(b, file, scope, path);
        const symbolId = path ? target && ref.lookup ? b.find(target.id, ref.lookup) : undefined
            : !ref.member && ref.lookup ? internalLookup(b, file, scope, ref.lookup) : undefined;
        b.access({ ...ref, lookup: path ? undefined : ref.lookup, scopeId: scope.id, file, symbolId });
        return;
    }
    const { start, end, body, params, write, signature, type, returnType } = fact;
    let { kind, name, definition } = fact;
    if (fact.path?.length) {
        const resolved = owner(b, file, scope, fact.path);
        if (resolved)
            scope = resolved;
        else {
            // Missing/ambiguous qualifier: preserve the spelling and body without
            // manufacturing a class or merging with an unrelated global function.
            name = [...fact.path, name].join("::");
            scope = { id: b.root(file), kind: "module" };
        }
    }
    const member = isClass(scope.kind);
    if (kind === "function" && member)
        kind = name === scope.name ? "constructor" : "method";
    if (kind === "variable") {
        if (member) {
            kind = "field";
            if (!fact.path?.length)
                definition = false;
        }
        else if (!["namespace", "global", "module"].includes(scope.kind))
            kind = "local";
    }
    if ((fact.internal || name.startsWith("(anonymous:")) && (scope.kind === "namespace" || scope.kind === "global")) {
        const id = scope.kind === "global" ? b.root(file) : b.block(scope.id, file, 0);
        queue(b).internal.set(`${scope.id}:${file}`, id);
        scope = { id, kind: "module", parent: scope, module: scope.module };
    }
    const key = ["block", "local", "lambda"].includes(kind) ? undefined : JSON.stringify([name, signature]);
    const role = definition ? "definition" : "declaration";
    const id = kind === "block" ? undefined : b.declare({ file, start, end, scopeId: scope.id, name, kind, key, type, returnType, role });
    if (id)
        for (const base of fact.bases ?? [])
            b.inherit(id, { file, name: base });
    if (write)
        b.access({ ...write, file, scopeId: scope.id, mode: "write", symbolId: id });
    if (!body)
        return;
    const module = kind === "namespace" ? b.module(file, name, "namespace", scope.module) : scope.module;
    const child = { id: id ? b.scope(id) : b.block(scope.id, file, start), parent: scope, kind, name, module };
    if (params && id) {
        const bind = () => b.parameters(id, params.map((param, i) => b.declare({ ...param, file, scopeId: child.id, key: String(i), role })));
        if (definition)
            bind();
        else
            queue(b).prototypes.push(bind);
    }
    for (const item of body)
        schedule(b, file, child, item);
}
function schedule(b, file, scope, fact) {
    if (fact.path?.length)
        queue(b)["mode" in fact ? "references" : "qualified"].push(() => emit(b, file, scope, fact));
    else
        emit(b, file, scope, fact);
}
export function cppSymbols(b, file, root) {
    const scope = { id: b.global(file), kind: "global" };
    for (const node of children(root)) {
        const facts = [];
        visit(node, facts);
        for (const fact of facts)
            schedule(b, file, scope, fact);
    }
}
