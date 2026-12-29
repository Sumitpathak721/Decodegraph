import { children } from "./grammar.js";
export const declarations = new Set(["method_declaration", "constructor_declaration", "local_function_statement",
    "function_definition", "function_declaration", "method", "singleton_method"]);
export const lambdas = new Set(["lambda_expression", "anonymous_method_expression", "lambda", "func_literal",
    "anonymous_function_creation_expression", "arrow_function"]);
const nested = new Set([...declarations, ...lambdas, "class", "module", "class_declaration"]);
const blocks = new Set(["block", "body_statement", "compound_statement", "then", "else", "else_clause", "colon_block"]);
const branches = new Set(["if_statement", "if", "unless", "if_modifier", "unless_modifier", "elsif", "else_if_clause"]);
const unsupported = /^(?:for|foreach|for_each|while|until|do|case|switch|select|try|rescue|begin|loop)(?:_|$)/;
const sensitive = /password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|[A-Za-z0-9_+-]{32,}/i;
export function source(file, node) {
    return { file, start: node.startIndex, end: node.endIndex, line: node.startPosition.row + 1 };
}
// Only static identifier positions may become labels. Never copy literals,
// arguments, interpolation, comments, or arbitrary expressions to a diagram.
export function nameOf(node) {
    if (!node || node.endIndex - node.startIndex > 160)
        return;
    const text = node.text.replace(/\s/g, "");
    if (/^\\?[@$\p{L}_][\p{L}\p{M}\p{N}_.:\\-]*[!?=]?$/u.test(text))
        return text;
}
// An interface declares a contract, not an implementation. Describe only
// the type and accessor keywords, never attributes, parameters or defaults.
export function interfaceSignature(node) {
    if (node.hasError || node.childForFieldName("body"))
        return;
    const type = node.childForFieldName("type");
    const name = type?.type === "array_type" ? nameOf(type.firstNamedChild) : nameOf(type);
    const suffix = name && !sensitive.test(name) ? ` · ${name}${type?.type === "array_type" ? "[]" : ""}` : "";
    if (node.type === "method_declaration")
        return `Interface method signature${suffix}`;
    if (node.type !== "property_declaration")
        return;
    const list = node.childForFieldName("accessors");
    if (!list)
        return;
    const accessors = [];
    for (const part of children(list)) {
        if (part.type !== "accessor_declaration" || part.childForFieldName("body"))
            return;
        const keyword = part.children.find(n => n && ["get", "set", "init"].includes(n.type));
        if (!keyword)
            return;
        accessors.push(keyword.type);
    }
    if (accessors.length)
        return `Interface property signature${suffix} · ${accessors.join(", ")}`;
}
function callee(node, ruby) {
    let name;
    let receiver = null;
    if (node.type === "command") {
        const word = node.childForFieldName("name")?.firstNamedChild;
        if (word?.type === "word")
            name = nameOf(word);
    }
    else if (node.type === "call") {
        name = nameOf(node.childForFieldName("method"));
        receiver = node.childForFieldName("receiver");
        if (receiver && !["constant", "scope_resolution", "self"].includes(receiver.type))
            return;
    }
    else if (ruby && node.type === "identifier") {
        // Ruby represents a bare, zero-argument send as an identifier.
        if (["call", "method_parameters", "pair"].includes(node.parent?.type ?? ""))
            return;
        name = nameOf(node);
    }
    else if (node.type === "member_call_expression" || node.type === "scoped_call_expression") {
        receiver = node.childForFieldName("object") ?? node.childForFieldName("scope");
        if (receiver?.type === "variable_name" && receiver.text !== "$this")
            return;
        const member = node.childForFieldName("name");
        if (member?.type === "name")
            name = nameOf(member);
    }
    else if (["call_expression", "invocation_expression", "function_call_expression"].includes(node.type)) {
        let fn = node.childForFieldName("function");
        if (fn?.type === "member_access_expression" || fn?.type === "selector_expression") {
            receiver = fn.childForFieldName("expression") ?? fn.childForFieldName("operand");
            fn = fn.childForFieldName("name") ?? fn.childForFieldName("field");
        }
        if (fn?.type === "generic_name")
            fn = fn.firstNamedChild;
        if (fn && ["identifier", "name", "field_identifier", "qualified_name"].includes(fn.type))
            name = nameOf(fn);
    }
    if (!name)
        return;
    const qualifier = nameOf(receiver);
    if (!receiver || qualifier)
        return { name, receiver: qualifier };
}
function* descendants(root) {
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (nested.has(node.type))
            continue;
        yield node;
        stack.push(...children(node).reverse());
    }
}
function bindings(node, body) {
    const names = new Set();
    function bind(n) {
        if (n?.type === "identifier")
            names.add(n.text);
    }
    const params = node.childForFieldName("parameters");
    if (params)
        for (const param of children(params)) {
            bind(param);
            for (const name of param.childrenForFieldName("name"))
                bind(name);
        }
    for (const root of body)
        for (const n of descendants(root)) {
            if (n.type === "variable_declarator")
                bind(n.firstNamedChild);
            if (n.type === "var_spec")
                bind(n.childForFieldName("name"));
            if (n.type === "assignment")
                bind(n.childForFieldName("left"));
            if (n.type === "short_var_declaration") {
                const left = n.childForFieldName("left");
                if (left)
                    children(left).forEach(bind);
            }
        }
    return names;
}
export function buildLogic(owner, node, body, diagnostics, reference, signature) {
    const { scope, source: { file } } = owner;
    const language = scope.language;
    const flow = { id: owner.opens, name: `${owner.label} · ${file}`, kind: "logic", scope, steps: [], edges: [] };
    const locals = signature ? new Set() : bindings(node, body);
    const lexicalBlocks = [];
    function step(part, kind, incoming, label, inspect = false) {
        const id = `${flow.id}:${flow.steps.length}`;
        const current = { id, label, kind, scope, source: source(file, part), fields: [] };
        flow.steps.push(current);
        for (const edge of incoming)
            flow.edges.push({ id: `${flow.id}:e${flow.edges.length}`, ...edge, to: id });
        if (inspect)
            for (const expr of descendants(part)) {
                const call = callee(expr, language === "ruby");
                if (!call || locals.has(call.receiver ?? call.name))
                    continue;
                if (current.label === label && !sensitive.test(call.name)) {
                    current.label = kind === "action" ? `Call ${call.name}` : `${label} · ${call.name}`;
                }
                reference(current, call, lexicalBlocks);
            }
        return current;
    }
    function walk(parts, incoming, depth) {
        if (depth > 80)
            throw new RangeError();
        for (const part of parts) {
            if (!incoming.length)
                break;
            if (declarations.has(part.type))
                continue;
            if (blocks.has(part.type)) {
                if (language === "csharp" && part.type === "block")
                    lexicalBlocks.unshift(part.startIndex);
                incoming = walk(children(part), incoming, depth + 1);
                if (language === "csharp" && part.type === "block")
                    lexicalBlocks.shift();
            }
            else if (branches.has(part.type)) {
                incoming = branch(part, incoming, depth + 1);
            }
            else {
                const command = part.type === "command" && callee(part, false)?.name;
                const thrown = part.type === "throw_statement" || part.firstNamedChild?.type === "throw_expression";
                const terminal = ["return", "return_statement", "exit_statement", "arrow_expression_clause"].includes(part.type)
                    || thrown || command === "return" || command === "exit";
                const unknown = unsupported.test(part.type);
                const label = terminal ? (command || (thrown ? "Throw" : part.type === "exit_statement" ? "Exit" : "Return"))
                    : part.type.replaceAll("_", " ");
                const current = step(part, terminal ? "result" : unknown ? "unknown" : "action", incoming, label, !unknown && command !== "return" && command !== "exit");
                if (unknown)
                    diagnostics.push(`${file}:${current.source.line}: Control flow not expanded: ${part.type}`);
                incoming = terminal ? [] : [{ from: current.id }];
            }
        }
        return incoming;
    }
    function branch(part, incoming, depth) {
        const live = [];
        const shell = language === "bash";
        const alternatives = shell ? children(part).filter(n => ["elif_clause", "else_clause"].includes(n.type))
            : part.childrenForFieldName("alternative");
        for (const clause of [part, ...alternatives]) {
            if (!clause)
                continue;
            // C# / Go / Ruby nest the next conditional; PHP and Bash use siblings.
            if (clause !== part && !["elif_clause", "else_if_clause"].includes(clause.type)) {
                return [...live, ...walk([clause], incoming, depth)];
            }
            let test = clause.childForFieldName("condition");
            const yes = clause.childForFieldName("consequence") ?? clause.childForFieldName("body");
            let then = yes ? [yes] : [];
            const init = clause.childForFieldName("initializer");
            if (init)
                incoming = walk([init], incoming, depth);
            if (shell) {
                const boundary = clause.children.find(n => n?.type === "then").startIndex;
                const parts = children(clause);
                const tests = parts.filter(n => n.startIndex < boundary);
                test = tests.pop();
                incoming = walk(tests, incoming, depth);
                then = parts.filter(n => n.startIndex > boundary && !["elif_clause", "else_clause"].includes(n.type));
            }
            if (!incoming.length)
                return live;
            const decision = step(test, "decision", incoming, "Check condition", true);
            const invert = clause.type.startsWith("unless");
            live.push(...walk(then, [{ from: decision.id, label: invert ? "No" : "Yes" }], depth));
            incoming = [{ from: decision.id, label: invert ? "Yes" : "No" }];
        }
        return [...live, ...incoming];
    }
    const start = step(node, "entry", [], owner.label);
    const live = walk(body, [{ from: start.id }], 0);
    if (live.length)
        step(body.at(-1) ?? node, "result", live, signature ?? "End");
    return flow;
}
