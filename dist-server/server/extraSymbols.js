import { posix } from "node:path";
import { declarations, lambdas, nameOf, source } from "./extraLogic.js";
import { children } from "./grammar.js";
const containers = new Map([
    ["class", "class"], ["class_declaration", "class"], ["record_declaration", "class"],
    ["struct_declaration", "struct"], ["trait_declaration", "type"],
    ["interface_declaration", "interface"], ["enum_declaration", "enum"],
]);
const namespaces = new Set(["module", "namespace_definition", "namespace_declaration", "file_scoped_namespace_declaration"]);
const assignments = new Set(["assignment", "operator_assignment", "assignment_expression", "augmented_assignment_expression",
    "assignment_statement", "short_var_declaration", "range_clause"]);
const selections = new Set(["member_access_expression", "selector_expression", "scoped_property_access_expression",
    "nullsafe_member_access_expression"]);
const skip = new Set(["using_directive", "namespace_use_declaration", "import_declaration", "package_clause",
    "attribute_list", "type_argument_list", "qualified_name", "generic_name", "name_colon", "preproc_directive"]);
function field(node, name) {
    return node.childForFieldName(name);
}
function names(node) {
    return node.childrenForFieldName("name").filter((n) => !!n);
}
function typeText(type) {
    return type && type.endIndex - type.startIndex <= 512 ? type.text : undefined;
}
export function extraSymbols(b, file, root, language) {
    const global = b.global(file);
    const script = b.root(file);
    const go = language === "go";
    const ruby = language === "ruby";
    const php = language === "php";
    const csharp = language === "csharp";
    const bash = language === "bash";
    let packageScope = script;
    function declare(node, scopeId, kind, name, type) {
        return b.declare({ ...source(file, node), scopeId, kind, name, type: typeText(type ?? null) });
    }
    function access(node, ctx, mode, lookup, symbolId, member = false) {
        b.access({ ...source(file, node), scopeId: ctx.scope, mode, lookup, symbolId, member });
    }
    // Only follow known lexical scopes. In particular a PHP $name is never
    // shorthand for $this->name, nor is a Go identifier an implicit selector.
    function local(ctx, name) {
        while (ctx) {
            const id = b.find(ctx.scope, name);
            if (id)
                return id;
            ctx = ctx.outer;
        }
    }
    function group(node, ctx) {
        const pkg = node.type === "package_clause";
        const name = nameOf(pkg ? node.firstNamedChild : field(node, "name"));
        if (!name)
            return { scope: global };
        const kind = pkg ? "package" : ruby ? "module" : "namespace";
        const key = pkg ? JSON.stringify([posix.dirname(file), name]) : name;
        const scopeId = php || pkg ? global : ctx.scope;
        const id = b.declare({ ...source(file, node), scopeId, name, key, kind });
        const parent = pkg && posix.dirname(file) !== "." ? b.module(file, posix.dirname(file), "module")
            : php ? undefined : ctx.module;
        const module = b.module(file, name, ruby && parent ? "submodule" : kind, parent);
        return { scope: b.scope(id), module };
    }
    // Package declarations can be in a later file. Keep only offsets and
    // names: the parser releases each tree before the deferred pass runs.
    function packageUse(node, ctx, mode, name) {
        const use = { ...source(file, node), scopeId: ctx.scope, mode };
        b.defer(() => b.access({ ...use, symbolId: b.find(packageScope, name) }));
    }
    function parameters(list, ctx, kind = "parameter") {
        const ids = [];
        if (!list)
            return ids;
        for (const param of list.type === "identifier" ? [list] : children(list)) {
            const type = field(param, "type");
            for (const part of param.type === "identifier" ? [param] : names(param)) {
                const name = nameOf(part);
                if (!name || (go && name === "_"))
                    continue;
                if (param.type === "property_promotion_parameter" && ctx.owner) {
                    declare(param, ctx.owner, "property", name, type);
                }
                ids.push(declare(param, ctx.scope, kind, name, type));
            }
        }
        return ids;
    }
    function callable(node, ctx, depth) {
        const lambda = lambdas.has(node.type);
        const name = lambda ? `<lambda@${node.startIndex}>` : nameOf(field(node, "name"));
        if (!name)
            return;
        const body = field(node, "body");
        const receiver = field(node, "receiver");
        if (go && receiver) {
            const type = nameOf(receiver.descendantsOfType("type_identifier")[0]);
            const owner = type ? b.receiverScope(packageScope, type) : undefined;
            ctx = { ...ctx, owner, scope: owner ?? b.block(ctx.scope, file, node.startIndex) };
        }
        const constructor = node.type === "constructor_declaration" || (php && ctx.owner && name.toLowerCase() === "__construct")
            || (ruby && node.type === "method" && name === "initialize");
        const method = node.type === "method_declaration" || node.type === "method_spec" || (ruby && ctx.owner);
        const kind = lambda ? "lambda" : constructor ? "constructor" : method ? "method" : "function";
        const result = field(node, go ? "result" : php ? "return_type" : "type");
        const id = b.declare({ ...source(file, node), scopeId: ctx.scope, name, kind,
            role: body || ruby ? "definition" : "declaration", returnType: typeText(result) });
        const fn = { scope: b.scope(id), callable: true, owner: ctx.owner,
            outer: lambda && node.type !== "anonymous_function_creation_expression" ? ctx : undefined };
        if (receiver)
            fn.receiver = parameters(receiver, fn)[0];
        else if (lambda)
            fn.receiver = ctx.receiver;
        const args = field(node, "parameters") ?? (lambda && node.firstNamedChild?.type === "identifier" ? node.firstNamedChild : null);
        b.parameters(id, parameters(args, fn));
        if (go && result?.type === "parameter_list")
            parameters(result, fn, "local");
        if (!body)
            return;
        // Function parameters and top-level Go short declarations share a scope.
        if (body.type === "block" && !ruby) {
            for (const part of children(body))
                visit(part, fn, depth + 1);
        }
        else
            visit(body, fn, depth + 1);
    }
    function variable(node, ctx, mode, declaration) {
        const name = node.type === "class_variable" ? node.text : nameOf(node);
        if (!name || (go && name === "_") || (php && name === "$this"))
            return;
        if (node.type === "class_variable" || node.type === "instance_variable" || node.type === "constant") {
            const scope = ctx.owner ?? ctx.scope;
            if (mode !== "read" && !b.find(scope, name)) {
                declare(declaration, scope, node.type === "constant" ? "constant" : "field", name);
            }
            return access(node, ctx, mode, name);
        }
        if (php || ruby) {
            let id = local(ctx, name);
            if (!id && mode !== "read")
                id = declare(declaration, ctx.scope, ctx.callable ? "local" : "variable", name);
            // Ruby parses a bare send like a local. Only attach a known data binding.
            if (id && ["variable", "local", "parameter"].includes(b.kind(id)))
                access(node, ctx, mode, undefined, id);
            else if (php)
                access(node, ctx, mode);
            return;
        }
        if (go) {
            const id = local(ctx, name);
            if (!id)
                return packageUse(node, ctx, mode, name);
            return access(node, ctx, mode, undefined, id);
        }
        access(node, ctx, mode, name);
    }
    function shellBinding(node, ctx, part, mode) {
        const name = nameOf(part);
        if (!name)
            return;
        const command = node.type === "declaration_command" ? node : node.parent;
        if (command?.type === "command")
            return; // command-local environment override
        const keyword = command?.type === "declaration_command" ? command.firstChild?.type : undefined;
        const localDecl = keyword === "local" || keyword === "declare" || keyword === "typeset";
        const scope = localDecl || b.find(ctx.scope, name) ? ctx.scope : script;
        const id = b.find(scope, name) ?? declare(node, scope, keyword === "readonly" ? "constant"
            : scope === script ? "variable" : "local", name);
        if (mode)
            access(part, ctx, mode, undefined, id);
    }
    function visit(node, ctx, depth, mode = "read", declaration = node) {
        if (csharp && node.type === "using_directive") {
            const target = children(node).find(n => n.type === "qualified_name" || n.type === "identifier")?.text.replace(/\s/g, "");
            if (target)
                b.importPackage(file, target);
            return;
        }
        if (depth > 100 || node.isError || node.isMissing || skip.has(node.type))
            return;
        const { type } = node;
        const walk = (part, how = "read") => {
            if (part)
                visit(part, ctx, depth + 1, how, how === "read" ? part : node);
        };
        const body = field(node, "body");
        if (namespaces.has(type)) {
            ctx = group(node, ctx);
            if (body)
                return walk(body);
            // The bundled C# grammar places the rest of the file inside the namespace.
            for (const part of children(node))
                if (part.id !== field(node, "name")?.id)
                    walk(part);
            return;
        }
        if (declarations.has(type) || type === "method_spec" || lambdas.has(type))
            return callable(node, ctx, depth);
        const goType = type === "type_spec" || type === "type_alias";
        const valueType = field(node, "type");
        const container = goType ? valueType?.type === "struct_type" ? "struct"
            : valueType?.type === "interface_type" ? "interface" : "type" : containers.get(type);
        if (container) {
            const name = nameOf(field(node, "name"));
            if (!name)
                return;
            const arity = field(node, "type_parameters")?.namedChildCount ?? 0;
            const id = b.declare({ ...source(file, node), scopeId: ctx.scope, kind: container, name,
                key: csharp ? `${name}/${arity}` : name, type: container === "type" ? typeText(valueType) : undefined });
            for (const clause of children(node)) {
                if (!["base_list", "base_clause", "class_interface_clause", "superclass"].includes(clause.type))
                    continue;
                for (const base of children(clause))
                    b.inherit(id, { file, name: base.text });
            }
            const owner = goType && ctx.scope === packageScope ? b.receiverScope(packageScope, name, id) : b.scope(id);
            ctx = { scope: owner, owner, module: ctx.module };
            if (type === "record_declaration") {
                const params = field(node, "parameters");
                if (params)
                    for (const part of children(params)) {
                        const prop = nameOf(field(part, "name"));
                        if (prop)
                            declare(part, owner, "property", prop, field(part, "type"));
                    }
            }
            if (goType && container !== "type")
                walk(valueType);
            else
                walk(body);
            return;
        }
        if (type === "enum_member_declaration" || type === "enum_case" || type === "const_element") {
            const name = nameOf(field(node, "name") ?? node.firstNamedChild);
            if (name)
                declare(node, ctx.scope, type === "const_element" ? "constant" : "enumMember", name);
            return walk(field(node, "value"));
        }
        if (type === "property_declaration") {
            if (php) {
                for (const part of children(node))
                    if (part.type === "property_element") {
                        const name = nameOf(part.firstNamedChild);
                        if (name)
                            declare(node, ctx.scope, "property", name, valueType);
                        if (part.lastNamedChild?.type === "property_initializer")
                            walk(part.lastNamedChild);
                    }
            }
            else {
                const name = nameOf(field(node, "name"));
                if (name)
                    declare(node, ctx.scope, "property", name, valueType);
                walk(field(node, "accessors"));
                walk(field(node, "value"));
            }
            return;
        }
        if (csharp && type === "variable_declaration") {
            const parent = node.parent;
            const constant = children(parent).some(p => p.type === "modifier" && p.text === "const");
            const kind = constant ? "constant" : parent.type.endsWith("field_declaration") ? "field" : "local";
            const site = parent.type.endsWith("field_declaration") || parent.type === "local_declaration_statement" ? parent : node;
            for (const part of children(node))
                if (part.type === "variable_declarator") {
                    const token = part.firstNamedChild;
                    const name = nameOf(token);
                    if (!token || !name)
                        continue;
                    const id = declare(site, ctx.scope, kind, name, valueType);
                    if (part.lastNamedChild?.type === "equals_value_clause") {
                        access(token, ctx, "write", undefined, id);
                        walk(part.lastNamedChild);
                    }
                }
            return;
        }
        if (go && ["field_declaration", "var_spec", "const_spec"].includes(type)) {
            const kind = type === "field_declaration" ? "field" : type === "const_spec" ? "constant"
                : ctx.callable ? "local" : "variable";
            const value = field(node, "value");
            walk(value);
            const identifiers = names(node);
            if (!identifiers.length && kind === "field" && valueType) {
                // Embedded fields are named for the unqualified type, excluding * and type arguments.
                const base = field(valueType, "type") ?? valueType;
                const name = nameOf(field(base, "name") ?? base);
                const type = b.file(file).slice(node.startIndex, valueType.endIndex);
                if (name)
                    b.declare({ ...source(file, node), scopeId: ctx.scope, kind, name, type });
            }
            for (const part of identifiers) {
                const name = nameOf(part);
                if (!name || name === "_")
                    continue;
                const id = declare(node, ctx.scope, kind, name, valueType);
                if (value)
                    access(part, ctx, "write", undefined, id);
            }
            return;
        }
        if (bash) {
            if (type === "variable_assignment") {
                const name = field(node, "name");
                walk(field(node, "value"));
                if (name)
                    shellBinding(node, ctx, name, node.children.some(c => c?.type === "+=") ? "both" : "write");
                return;
            }
            if (type === "declaration_command") {
                for (const part of children(node)) {
                    if (part.type === "variable_name")
                        shellBinding(node, ctx, part);
                    else
                        walk(part);
                }
                return;
            }
            if (type === "simple_expansion" || type === "expansion") {
                const token = node.firstNamedChild;
                const name = token?.type === "variable_name" && nameOf(token);
                if (name && node.endIndex - node.startIndex === name.length + (type === "simple_expansion" ? 1 : 3)) {
                    return access(node, ctx, "read", name, b.find(ctx.scope, name) ?? b.find(script, name));
                }
            }
            if (type === "for_statement") {
                const iterator = field(node, "variable");
                if (iterator)
                    shellBinding(node, ctx, iterator, "write");
                for (const part of children(node))
                    if (part.id !== iterator?.id)
                        walk(part);
                return;
            }
        }
        if ((go || csharp) && ["block", "for_statement", "for_each_statement", "catch_clause", "if_statement"].includes(type)
            || ruby && (type === "block" || type === "do_block")) {
            ctx = { ...ctx, outer: ctx, scope: b.block(ctx.scope, file, node.startIndex) };
            if (ruby) {
                parameters(field(node, "parameters"), ctx);
                return walk(body);
            }
            if (type === "for_each_statement") {
                const token = field(node, "left");
                const name = nameOf(token);
                if (token && name)
                    declare(token, ctx.scope, "local", name, valueType);
                walk(field(node, "right"));
                return walk(body);
            }
        }
        if (type === "catch_declaration") {
            const name = nameOf(field(node, "name"));
            if (name)
                declare(node, ctx.scope, "local", name, valueType);
            return;
        }
        if (assignments.has(type)) {
            const left = field(node, "left");
            const op = field(node, "operator") ?? children(node).find(p => p.type === "assignment_operator");
            const short = type === "short_var_declaration" || (type === "range_clause" && node.children.some(p => p?.type === ":="));
            if (short && left) {
                // Go bindings start at the end of the declaration, including `x := x`.
                walk(field(node, "right"));
                for (const part of children(left)) {
                    const name = nameOf(part);
                    if (!name || name === "_")
                        continue;
                    const id = b.find(ctx.scope, name) ?? declare(node, ctx.scope, "local", name);
                    access(part, ctx, "write", undefined, id);
                }
                return;
            }
            const both = type === "operator_assignment" || type === "augmented_assignment_expression" || (op && op.text !== "=");
            walk(left, both ? "both" : "write");
            return walk(field(node, "right"));
        }
        if (type === "expression_list" || type === "parenthesized_expression" || type === "left_assignment_list") {
            for (const child of children(node))
                visit(child, ctx, depth + 1, mode, declaration);
            return;
        }
        if (["inc_statement", "dec_statement", "update_expression"].includes(type)
            || (type.endsWith("_unary_expression") && node.children.some(p => p?.type === "++" || p?.type === "--"))) {
            return walk(node.firstNamedChild, "both");
        }
        if (csharp && type === "argument" && ["ref", "out"].includes(node.firstChild?.type ?? "")) {
            return walk(node.lastNamedChild, node.firstChild?.type === "out" ? "write" : "both");
        }
        if (selections.has(type) || (ruby && type === "call" && mode !== "read")) {
            const receiver = field(node, "expression") ?? field(node, "operand") ?? field(node, "object")
                ?? field(node, "scope") ?? field(node, "receiver");
            const part = field(node, "name") ?? field(node, "field") ?? field(node, "method");
            const qualifier = nameOf(receiver);
            const name = nameOf(part);
            const own = csharp ? receiver?.type === "this_expression"
                : go ? !!ctx.receiver && !!qualifier && local(ctx, qualifier) === ctx.receiver
                    : php ? qualifier === "$this" || qualifier === "self" : receiver?.type === "self";
            if (!own || go)
                walk(receiver);
            if (!name || !qualifier || node.endIndex - node.startIndex > 320)
                return;
            const lookup = php && !name.startsWith("$") ? `$${name}` : name;
            if (php && part?.type === "variable_name" && type !== "scoped_property_access_expression")
                return walk(part);
            if (own)
                return access(node, ctx, mode, ctx.owner ? lookup : undefined, undefined, own);
            return b.access({ ...source(file, node), scopeId: ctx.scope, mode, lookup, member: true, via: qualifier });
        }
        if (php && type === "class_constant_access_expression") {
            const [owner, constant] = children(node).map(nameOf);
            if (!owner || !constant)
                return;
            const own = owner === "self" || owner === "static";
            return b.access({ ...source(file, node), scopeId: ctx.scope, mode: "read", lookup: constant, member: true, via: own ? undefined : owner });
        }
        if (ruby && type === "call") {
            const args = field(node, "arguments");
            const method = nameOf(field(node, "method"));
            if (ctx.owner && method && !args && field(node, "receiver")?.type === "self") {
                const id = b.find(ctx.owner, method);
                if (id && b.kind(id) === "property")
                    return access(node, ctx, "read", undefined, id);
            }
            if (ctx.owner && !ctx.callable && !field(node, "receiver") && args && /^attr_(reader|writer|accessor)$/.test(method ?? "")) {
                for (const arg of children(args))
                    if (arg.type === "simple_symbol" && /^:[\p{L}_][\p{L}\p{N}_]*$/u.test(arg.text)) {
                        declare(arg, ctx.owner, "property", arg.text.slice(1));
                    }
                return;
            }
            walk(field(node, "receiver"));
            walk(args);
            return walk(field(node, "block"));
        }
        if (type === "invocation_expression" || type === "call_expression") {
            const fn = field(node, "function");
            if (fn && selections.has(fn.type)) {
                const receiver = field(fn, go ? "operand" : "expression");
                const part = field(fn, go ? "field" : "name");
                const method = nameOf(part);
                const qualifier = nameOf(receiver);
                const own = csharp ? receiver?.type === "this_expression"
                    : go ? !!ctx.receiver && !!qualifier && local(ctx, qualifier) === ctx.receiver : false;
                if (!own || go)
                    walk(receiver);
                if (part && method) {
                    const use = { file, start: part.startIndex, end: part.endIndex, scopeId: ctx.scope, mode: "read", call: true };
                    if (own)
                        b.access({ ...use, lookup: method, member: true });
                    else if (receiver?.type === "identifier")
                        b.access({ ...use, lookup: method, member: true, via: receiver.text });
                    else
                        b.access(use);
                }
            }
            else if (fn?.type !== "identifier")
                walk(fn);
            return walk(field(node, "arguments"));
        }
        if (["identifier", "variable_name", "instance_variable", "class_variable", "constant"].includes(type)) {
            return variable(node, ctx, mode, declaration);
        }
        for (const part of children(node))
            if (part.id !== valueType?.id)
                walk(part);
    }
    let ctx = { scope: bash ? script : global };
    const parts = children(root);
    if (go) {
        const pkg = parts.find(node => node.type === "package_clause");
        if (pkg)
            ctx = group(pkg, ctx);
        packageScope = ctx.scope;
    }
    for (const node of parts) {
        if (php && node.type === "namespace_definition" && !field(node, "body"))
            ctx = group(node, ctx);
        else if ((csharp && node.type === "global_statement") ||
            ((php || ruby) && !namespaces.has(node.type) && !containers.has(node.type) && !declarations.has(node.type))) {
            visit(node, { scope: script }, 0);
        }
        else
            visit(node, ctx, 0);
    }
}
