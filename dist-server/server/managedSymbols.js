import { pythonFile } from "./extensions.js";
import { children, classes, decorators, functions } from "./grammar.js";
function span(node) {
    return { start: node.startIndex, end: node.endIndex };
}
function pythonModules(b, file) {
    const parts = file.replace(pythonFile, "").split(/[/\\]/);
    const module = parts.pop();
    let parent;
    let name = "";
    for (const part of parts) {
        name = name ? `${name}.${part}` : part;
        parent = b.module(file, name, "package", parent);
    }
    if (!parent || module !== "__init__") {
        b.module(file, name ? `${name}.${module}` : module, parent ? "submodule" : "module", parent);
    }
}
function declaredType(node, dimensions = node) {
    const type = node.childForFieldName("type");
    if (type)
        return type.text + (dimensions.childForFieldName("dimensions")?.text ?? "");
    if (node.type === "catch_formal_parameter")
        return children(node).find(n => n.type === "catch_type")?.text;
}
function parameters(list) {
    if (!list)
        return [];
    const items = list.type === "identifier" ? [list] : children(list);
    return items.flatMap(node => {
        let name = node.childForFieldName("name") ?? node;
        let type = declaredType(node);
        if (node.type === "spread_parameter") {
            const parts = children(node).filter(n => n.type !== "modifiers");
            name = parts.at(-1)?.childForFieldName("name") ?? node;
            type = `${parts[0].text}...`;
        }
        else {
            if (name.type === "typed_parameter")
                name = name.firstNamedChild;
            if (name.type.endsWith("splat_pattern"))
                name = name.firstNamedChild;
        }
        // Python separators (/, *) and Java's explicit receiver aren't parameters.
        return name.type === "identifier" ? [{ node, name: name.text, type }] : [];
    });
}
export function managedSymbols(b, file, root, language) {
    const python = language === "python";
    const moduleScope = b.root(file);
    let scopeId = moduleScope;
    if (python)
        pythonModules(b, file);
    else {
        const pkg = children(root).find(n => n.type === "package_declaration");
        if (pkg) {
            const name = children(pkg).at(-1).text.replace(/\s/g, "");
            b.module(file, name, "package");
            scopeId = b.scope(b.declare({ file, ...span(pkg), scopeId: b.global(file), kind: "package", name, key: name }));
        }
    }
    function declare(node, scopeId, kind, name, type) {
        return b.declare({ file, ...span(node), scopeId, kind, name, type, decorators: decorators(node) });
    }
    function javaBinding(node, scopeId, kind, part = node) {
        const target = part.childForFieldName("name");
        const symbolId = declare(node, scopeId, kind, target.text, declaredType(node, part));
        if (part.type !== "variable_declarator" || part.childForFieldName("value")) {
            b.access({ file, ...span(target), scopeId, mode: "write", symbolId });
        }
    }
    function callable(node, ctx) {
        const lambda = node.type === "lambda" || node.type === "lambda_expression";
        const method = !lambda && ctx.kind === "class";
        const name = node.childForFieldName("name")?.text ?? `<lambda@${node.startIndex}>`;
        const body = node.childForFieldName("body");
        const constructor = node.type.endsWith("constructor_declaration") || (method && python && name === "__init__");
        const kind = lambda ? "lambda" : constructor ? "constructor" : method ? "method" : "function";
        const returnType = python ? node.childForFieldName("return_type")?.text : declaredType(node);
        const wrappers = decorators(node);
        const id = b.declare({ file, ...span(node), scopeId: ctx.scopeId, kind, name, returnType,
            decorators: wrappers, role: body ? "definition" : "declaration" });
        const scopeId = b.scope(id);
        const list = node.childForFieldName("parameters") ?? (node.type === "compact_constructor_declaration"
            ? node.parent?.parent?.childForFieldName("parameters") : null);
        const params = parameters(list ?? null);
        b.parameters(id, params.map(p => declare(p.node, scopeId, "parameter", p.name, p.type)));
        if (python)
            for (const p of params)
                visit(p.node.childForFieldName("value"), ctx);
        // Nested functions and lambdas can capture self, but a same-named
        // parameter, a static method or a new class breaks that association.
        let receiver = ctx.receiver;
        if (python && method) {
            const isStatic = wrappers.some(name => name === "staticmethod" || name === "builtins.staticmethod");
            if (!isStatic && ["self", "cls"].includes(params[0]?.name))
                receiver = params[0].name;
        }
        else if (params.some(p => p.name === receiver))
            receiver = undefined;
        visit(body, { scopeId, kind: "function", classScope: ctx.classScope, receiver });
    }
    function access(node, ctx, mode, binding, type) {
        const { scopeId } = ctx;
        const use = { file, ...span(node), scopeId, mode };
        const annotationOnly = binding?.type === "assignment" && !binding.childForFieldName("right");
        if (node.type === "identifier") {
            const name = node.text;
            const global = ctx.globals?.has(name);
            const owner = global ? moduleScope : scopeId;
            let symbolId;
            if (binding && !ctx.nonlocals?.has(name)) {
                const kind = global || ctx.kind === "module" ? "variable" : ctx.kind === "class" ? "field" : "local";
                symbolId = b.find(owner, name) ?? declare(binding, owner, kind, name, type);
                if (ctx.receiver === name)
                    ctx.receiver = undefined;
            }
            if (annotationOnly)
                return;
            if (global || ctx.kind === "class")
                symbolId ??= b.find(owner, name);
            b.access({ ...use, symbolId, lookup: symbolId || global ? undefined : name });
            return;
        }
        if (node.type === "attribute" || node.type === "field_access") {
            const object = node.childForFieldName("object");
            const field = node.childForFieldName(python ? "attribute" : "field");
            const name = field.text;
            const own = python ? object.type === "identifier" && object.text === ctx.receiver : object.type === "this";
            if (python && own && ctx.classScope && binding && mode === "write" && !b.find(ctx.classScope, name)) {
                declare(binding, ctx.classScope, "field", name, type);
            }
            if (!own)
                visit(object, ctx);
            // Names on unknown receivers must never fall back to a lexical match.
            if (annotationOnly)
                return;
            if (own)
                b.access({ ...use, lookup: name, member: true });
            else if (["identifier", "super"].includes(object.type))
                b.access(use);
            else
                b.access({ ...use, ...span(field) });
            return;
        }
        if (node.type === "parenthesized_expression" || node.type.endsWith("_pattern")
            || node.type === "pattern_list" || node.type === "as_pattern_target") {
            for (const part of children(node))
                access(part, ctx, mode, binding, type);
        }
        else {
            // Indexing writes through a container, not to the container variable.
            visit(node, ctx);
        }
    }
    function visit(node, ctx) {
        if (!node)
            return;
        const { scopeId } = ctx;
        const name = node.childForFieldName("name");
        if (classes.includes(node.type) || node.type === "class_body" || node.type === "annotation_type_declaration") {
            const kind = node.type === "enum_declaration" ? "enum" :
                ["interface_declaration", "annotation_type_declaration"].includes(node.type) ? "interface" : "class";
            const id = declare(node, scopeId, kind, name?.text ?? `<anonymous@${node.startIndex}>`);
            const classScope = b.scope(id);
            if (node.type === "record_declaration") {
                for (const p of parameters(node.childForFieldName("parameters")))
                    declare(p.node, classScope, "field", p.name, p.type);
            }
            const body = node.childForFieldName("body") ?? node;
            const inner = { scopeId: classScope, kind: "class", classScope };
            for (const item of children(body))
                visit(item, inner);
            return;
        }
        if (functions.includes(node.type) || node.type === "lambda" || node.type === "lambda_expression"
            || node.type === "annotation_type_element_declaration") {
            return callable(node, ctx);
        }
        const child = (field) => node.childForFieldName(field);
        switch (node.type) {
            case "package_declaration":
            case "type":
            case "modifiers":
            case "break_statement":
            case "continue_statement":
            case "decorator":
                return;
            case "module_declaration":
                b.module(file, name.text, "module");
                declare(node, b.global(file), "module", name.text);
                return;
            case "import_declaration": {
                const parts = children(node);
                if (parts.at(-1)?.type !== "asterisk") {
                    declare(node, moduleScope, "import", parts[0].childForFieldName("name")?.text ?? parts[0].text);
                }
                return;
            }
            case "import_statement":
            case "import_from_statement":
                for (const item of node.childrenForFieldName("name")) {
                    if (item)
                        declare(item, scopeId, "import", item.childForFieldName("alias")?.text ?? item.text.split(".")[0]);
                }
                return;
            case "global_statement":
            case "nonlocal_statement": {
                const set = node.type === "global_statement" ? ctx.globals ??= new Set() : ctx.nonlocals ??= new Set();
                for (const part of children(node))
                    set.add(part.text);
                return;
            }
            case "enum_constant":
                declare(node, scopeId, "enumMember", name.text);
                visit(child("arguments"), ctx);
                visit(child("body"), ctx);
                return;
            case "field_declaration":
            case "constant_declaration":
            case "local_variable_declaration": {
                const kind = node.type === "local_variable_declaration" ? "local" : node.type === "constant_declaration" ? "constant" : "field";
                for (const part of node.childrenForFieldName("declarator")) {
                    if (!part)
                        continue;
                    javaBinding(node, scopeId, kind, part);
                    visit(part.childForFieldName("value"), ctx);
                }
                return;
            }
            case "enhanced_for_statement":
            case "catch_clause":
            case "try_with_resources_statement":
            case "for_statement":
            case "block":
            case "constructor_body": {
                if (python) {
                    if (node.type === "for_statement") {
                        visit(child("right"), ctx);
                        access(child("left"), ctx, "write", node);
                        visit(child("body"), ctx);
                        visit(child("alternative"), ctx);
                        return;
                    }
                    break;
                }
                const inner = { ...ctx, scopeId: b.block(scopeId, file, node.startIndex), kind: "block" };
                if (node.type === "enhanced_for_statement") {
                    visit(child("value"), ctx);
                    javaBinding(node, inner.scopeId, "local");
                    visit(child("body"), inner);
                    return;
                }
                ctx = inner;
                break;
            }
            case "catch_formal_parameter":
            case "resource":
                if (name) {
                    javaBinding(node, scopeId, "local");
                    visit(child("value"), ctx);
                    return;
                }
                break;
            case "list_comprehension":
            case "set_comprehension":
            case "dictionary_comprehension":
            case "generator_expression": {
                // Only the first iterable evaluates outside the comprehension.
                const inner = { ...ctx, scopeId: b.block(scopeId, file, node.startIndex), kind: "block" };
                const [body, ...clauses] = children(node);
                for (const [i, clause] of clauses.entries()) {
                    if (clause.type !== "for_in_clause")
                        visit(clause, inner);
                    else {
                        for (const item of clause.childrenForFieldName("right"))
                            visit(item, i ? inner : ctx);
                        access(clause.childForFieldName("left"), inner, "write", clause);
                    }
                }
                visit(body, inner);
                return;
            }
            case "as_pattern_target":
                return access(node, ctx, "write", node);
            case "named_expression":
                access(name, ctx, "write", node);
                visit(child("value"), ctx);
                return;
            case "assignment":
            case "augmented_assignment":
            case "assignment_expression": {
                const compound = node.type === "augmented_assignment" || (!python && child("operator")?.type !== "=");
                access(child("left"), ctx, compound ? "both" : "write", python ? node : undefined, child("type")?.text);
                visit(child("right"), ctx);
                return;
            }
            case "update_expression":
                return access(children(node)[0], ctx, "both");
            case "attribute":
            case "field_access":
            case "identifier":
                return access(node, ctx, "read");
            case "keyword_argument":
                return visit(child("value"), ctx);
            case "method_invocation":
                visit(child("object"), ctx);
                visit(child("arguments"), ctx);
                return;
        }
        for (const part of children(node))
            visit(part, ctx);
    }
    visit(root, { scopeId, kind: "module" });
}
