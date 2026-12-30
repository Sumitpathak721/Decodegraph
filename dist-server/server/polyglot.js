import { boundedInteger, sensitiveName } from "../shared.js";
import { children, classes, cppIntegerParameters, definitions, functions, lambdaOwner, otherLanguage } from "./grammar.js";
import { collectBindings } from "./userActions.js";
import { cppSymbols } from "./cppSymbols.js";
import { managedSymbols } from "./managedSymbols.js";
export { otherLanguage };
// web-tree-sitter parses JS strings in UTF-16, just like String.slice and TS.
function source(file, node) {
    return { file, start: node.startIndex, end: node.endIndex, line: node.startPosition.row + 1 };
}
export function sensitive(text) {
    return sensitiveName.test(text) || /[A-Za-z0-9_+-]{32,}/.test(text);
}
// Keep identifiers and operators visible. Replace only value spans, using
// parser offsets so escaped strings and multiline literals stay intact.
export function logicLabel(text, start, ranges) {
    let shown = "", offset = 0;
    if (ranges)
        for (const [from, to] of ranges) {
            if (from - start < offset)
                continue;
            shown += text.slice(offset, from - start) + "‹value›";
            offset = to - start;
        }
    const label = (shown + text.slice(offset)).trim();
    return label.length > 2048 ? label.slice(0, 2047) + "…" : label;
}
function* protectedValues(part, maskNumbers) {
    const stack = [part];
    while (stack.length) {
        const node = stack.pop();
        if (/string|character_literal|char_literal|comment|preproc_arg/.test(node.type)
            || (/integer|number_literal|float/.test(node.type) && (maskNumbers || sensitive(node.text)))) {
            yield [node.startIndex, node.endIndex];
        }
        else {
            for (let i = node.namedChildCount - 1; i >= 0; i--)
                stack.push(node.namedChild(i));
        }
    }
}
const nested = new Set([...functions, ...classes, "decorated_definition", "lambda", "lambda_expression"]);
const blocks = new Set(["block", "compound_statement", "constructor_body", "else_clause"]);
const actions = new Set(["expression_statement", "declaration", "local_variable_declaration", "pass_statement",
    "import_statement", "import_from_statement", "explicit_constructor_invocation"]);
const terminals = new Set(["return_statement", "throw_statement", "raise_statement"]);
// Whitelist complete tokens at specific grammar positions. In particular, do
// not descend into unary operators, call arguments, indexing or arithmetic.
function integer(node) {
    return ["integer", "decimal_integer_literal", "number_literal"].includes(node.type)
        && boundedInteger(node.text);
}
function editable(node, kind, allowIntegerReturn, cppParams) {
    if (allowIntegerReturn && node.type === "return_statement") {
        const values = children(node);
        if (values.length === 1 && integer(values[0]))
            return values[0];
    }
    if (kind !== "decision" || !["comparison_operator", "binary_expression"].includes(node.type))
        return;
    const parts = node.children.filter((n) => !!n && !n.isExtra);
    if (parts.length !== 3 || !["<", ">", "<=", ">=", "==", "!="].includes(parts[1].type))
        return;
    const [left, , right] = parts;
    const [name, value] = left.type === "identifier" ? [left, right] : [right, left];
    if (name.type === "identifier" && integer(value) && (!cppParams || cppParams.has(name.text)))
        return value;
}
function condition(node) {
    const test = node.childForFieldName("condition");
    if (test.type === "condition" || test.type === "condition_clause") {
        const values = children(test);
        if (values.length === 1)
            return values[0];
    }
    return test;
}
export function connect(flow, to, incoming) {
    for (const edge of incoming)
        flow.edges.push({ id: `${flow.id}:e${flow.edges.length}`, ...edge, to });
}
const breakScopes = new Set(["while_statement", "for_statement", "do_statement", "for_range_loop",
    "enhanced_for_statement", "switch_statement", "switch_expression"]);
function mayBreakLoop(part) {
    if (part.type === "break_statement")
        return !children(part).length;
    if (nested.has(part.type))
        return false;
    if (breakScopes.has(part.type)) {
        // Python's loop else runs outside that loop's break scope.
        const alternative = part.childForFieldName("alternative");
        return !!alternative && mayBreakLoop(alternative);
    }
    return children(part).some(mayBreakLoop);
}
export function loopConstant(test, python = false) {
    if (test === undefined || test === (python ? "True" : "true") || test === "1")
        return true;
    if (test === (python ? "False" : "false") || test === "0")
        return false;
}
// Only ordinary if branches use Yes/No: React walkthroughs must stop at a
// loop rather than guess the number of iterations or a visible outcome.
export function loopPaths(flow, head, constant, body, otherwise) {
    const breaks = [];
    if (constant !== false) {
        const live = body([{ from: head.id, label: "Enter" }], (step, label) => {
            const edge = { from: step.id, label };
            if (label === "Continue")
                connect(flow, head.id, [edge]);
            else
                breaks.push(edge);
            // An opaque construct can suppress a break, e.g. in a finally clause.
            return label === "Possible break" ? [{ from: step.id, label: "Possible fallthrough" }] : [];
        });
        // An empty body repeats immediately. Keep trailing if labels and inversion fields.
        for (const edge of live)
            if (!edge.label || edge.from === head.id)
                edge.label = "Repeat";
        connect(flow, head.id, live);
    }
    if (constant === true)
        return breaks;
    const exit = [{ from: head.id, label: "Exit" }];
    return [...(otherwise ? otherwise(exit) : exit), ...breaks];
}
function logicFlow(fn, owner, result, references, shadowed) {
    const { file, text, node, body, scope } = fn;
    const lambda = node.type === "lambda" || node.type === "lambda_expression";
    const readOnly = lambda || node.tree.rootNode.hasError;
    const cppParams = !readOnly && scope.language === "cpp" ? cppIntegerParameters(fn) : undefined;
    const flow = { id: owner.opens, name: `${owner.label} · ${file}`, kind: "logic", scope, steps: [], edges: [] };
    function step(part, kind, incoming, title) {
        const hidden = sensitive(owner.label) || (!title && sensitive(part.text));
        const label = title ?? logicLabel(part.text, part.startIndex, hidden ? protectedValues(part, sensitiveName.test(owner.label) || sensitiveName.test(part.text)) : undefined);
        const id = `${flow.id}:${flow.steps.length}`;
        const current = { id, label, kind, scope, source: source(file, part), fields: [] };
        flow.steps.push(current);
        connect(flow, id, incoming);
        if (title || kind === "unknown")
            return current;
        const literal = !readOnly && !hidden && editable(part, kind, fn.allowIntegerReturn, cppParams);
        if (literal) {
            const span = source(file, literal);
            const value = literal.text;
            if (text.slice(span.start, span.end) === value) {
                const key = `${id}:v0`;
                result.fields.push({ id: key, ...span, kind: "number", value, integerOnly: true, label: `Value · ${owner.label}:${span.line}` });
                owner.fields.push(key);
                current.fields.push(key);
            }
        }
        for (const expr of descendants(part)) {
            const ref = callee(expr);
            if (!ref)
                continue;
            const names = candidates(fn, ref, shadowed);
            if (names.length)
                references.push({ owner, step: current, names });
        }
        return current;
    }
    // A return/throw consumes its path. Python represents each elif as a
    // sibling alternative; Java and C++ nest another if under their else.
    function walk(part, incoming, jump) {
        if (nested.has(part.type) || part.type === ";")
            return incoming;
        if (blocks.has(part.type)) {
            for (const child of children(part)) {
                if (!incoming.length)
                    break;
                incoming = walk(child, incoming, jump);
            }
            return incoming;
        }
        if (part.type === "while_statement" || (part.type === "for_statement" && scope.language !== "python"
            && !part.childForFieldName("initializer") && !part.childForFieldName("init") && !part.childForFieldName("update"))) {
            const test = part.childForFieldName("condition") && condition(part);
            const head = test ? step(test, "decision", incoming) : step(part.firstChild, "decision", incoming, "Loop (no condition)");
            const constant = loopConstant(test?.text, scope.language === "python");
            const alternative = part.childForFieldName("alternative");
            return loopPaths(flow, head, constant, (enter, inner) => walk(part.childForFieldName("body"), enter, inner), alternative ? exit => walk(alternative, exit, jump) : undefined);
        }
        if (jump && (part.type === "break_statement" || part.type === "continue_statement") && !children(part).length) {
            return jump(step(part, "action", incoming), part.type === "break_statement" ? "Break" : "Continue");
        }
        if (part.type === "if_statement") {
            const live = [];
            for (const clause of [part, ...part.childrenForFieldName("alternative")]) {
                if (!clause)
                    continue;
                if (clause !== part && clause.type !== "elif_clause")
                    return [...live, ...walk(clause, incoming, jump)];
                const decision = step(condition(clause), "decision", incoming);
                live.push(...walk(clause.childForFieldName("consequence"), [{ from: decision.id, label: "Yes" }], jump));
                incoming = [{ from: decision.id, label: "No" }];
            }
            return [...live, ...incoming];
        }
        const terminal = terminals.has(part.type) || (lambda && part === body);
        const kind = terminal ? "result" : actions.has(part.type) ? "action" : "unknown";
        const current = step(part, kind, incoming);
        if (kind === "unknown") {
            result.diagnostics.push(`${file}:${current.source.line}: Control flow not expanded: ${part.type}`);
            if (jump && mayBreakLoop(part))
                return jump(current, "Possible break");
        }
        return terminal ? [] : [{ from: current.id }];
    }
    const start = step(node, "entry", [], owner.label);
    const live = walk(body, [{ from: start.id }]);
    if (live.length)
        step(body, "result", live, "End");
    return flow;
}
// Don't attribute calls or bindings in another function to this one.
function* descendants(root) {
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (node !== root && nested.has(node.type))
            continue;
        yield node;
        stack.push(...children(node).reverse());
    }
}
function localBindings(node) {
    const names = new Set();
    for (const n of descendants(node)) {
        if (n.type === "parameters") {
            for (const param of children(n))
                names.add(param.childForFieldName("name")?.text ?? param.firstNamedChild?.text ?? param.text);
        }
        else if (n.type === "import_from_statement" || n.type === "import_statement") {
            for (const item of n.childrenForFieldName("name")) {
                if (item)
                    names.add(item.childForFieldName("alias")?.text ?? item.text.split(".")[0]);
            }
        }
        else if (["formal_parameter", "variable_declarator"].includes(n.type)) {
            const name = n.childForFieldName("name");
            if (name)
                names.add(name.text);
        }
        else if (["assignment", "for_statement"].includes(n.type)) {
            const left = n.childForFieldName("left");
            if (left)
                names.add(left.text);
        }
        else if (["parameter_declaration", "declaration", "init_declarator"].includes(n.type)) {
            let name = n.childForFieldName("declarator");
            while (name && name.type !== "identifier")
                name = name.childForFieldName("declarator") ?? name.firstNamedChild;
            if (name)
                names.add(name.text);
        }
    }
    return names;
}
function callee(node) {
    if (node.type === "method_invocation") {
        const receiver = node.childForFieldName("object");
        if (receiver && !["identifier", "this"].includes(receiver.type))
            return;
        return [receiver?.text, node.childForFieldName("name")?.text].filter(Boolean).join(".");
    }
    if (node.type !== "call" && node.type !== "call_expression")
        return;
    const expr = node.childForFieldName("function");
    if (expr?.type === "identifier" || expr?.type === "qualified_identifier")
        return expr.text.replace(/\s/g, "");
    if (expr?.type === "attribute" && expr.childForFieldName("object")?.type === "identifier") {
        return expr.text.replace(/\s/g, "");
    }
    if (expr?.type === "field_expression" && expr.childForFieldName("argument")?.type === "this") {
        return `this::${expr.childForFieldName("field")?.text}`;
    }
}
// Simple class name declared for a Java parameter, local, or enclosing class field.
function declaredClass(node, name) {
    const findType = (root, fieldOnly) => {
        for (const n of descendants(root)) {
            const declared = !fieldOnly && n.type === "formal_parameter" ? [n.childForFieldName("name")]
                : !fieldOnly && n.type === "local_variable_declaration" ? n.childrenForFieldName("declarator").map(d => d?.childForFieldName("name"))
                    : fieldOnly && n.type === "field_declaration" ? n.childrenForFieldName("declarator").map(d => d?.childForFieldName("name"))
                        : [];
            if (!declared.some(d => d?.text === name))
                continue;
            const type = n.childForFieldName("type")?.text.replace(/<.*$/s, "");
            return type && type !== "var" && /^\w+$/.test(type) ? type : undefined;
        }
    };
    return findType(node, false) ?? (node.parent ? findType(node.parent, true) : undefined);
}
function javaImportedPackages(root, typeName) {
    const pkgs = [];
    for (const child of children(root)) {
        if (child.type !== "import_declaration")
            continue;
        const parts = children(child);
        const target = parts[0]?.text.replace(/\s/g, "");
        if (!target)
            continue;
        if (parts.at(-1)?.type === "asterisk")
            pkgs.push(target);
        else if (target.endsWith(`.${typeName}`))
            return [target.slice(0, -typeName.length - 1)];
    }
    return pkgs;
}
// Produce lookup keys from innermost to outermost; never fall back to a
// project-wide short name. A known overload set stops lookup at that scope.
function candidates(fn, ref, shadowed) {
    const { language, module, containers } = fn.scope;
    const sep = language === "cpp" ? "::" : ".";
    const [receiver, member] = ref.split(sep);
    const qualify = (...parts) => [module, ...parts].join(sep);
    if (language === "python") {
        if (member && ["self", "cls"].includes(receiver)) {
            const first = fn.node.childForFieldName("parameters")?.firstNamedChild;
            if (fn.classDepths.at(-1) !== containers.length || first?.text !== receiver)
                return [];
            return [qualify(...containers, member)];
        }
        if (shadowed?.has(receiver))
            return [];
        const names = [];
        if (shadowed)
            names.push(qualify(...containers, fn.name, ref));
        for (let depth = containers.length; depth >= 0; depth--) {
            if (!fn.classDepths.includes(depth))
                names.push(qualify(...containers.slice(0, depth), ref));
        }
        return names;
    }
    if (member && receiver === "this")
        return [qualify(...containers, member)];
    if (language === "java") {
        if (!member)
            return [qualify(...containers, ref)];
        // A typed parameter, local, or enclosing class field calls a member of its declared class.
        const type = declaredClass(fn.node, receiver);
        if (type) {
            const imported = javaImportedPackages(fn.node.tree.rootNode, type).map(pkg => `${pkg}.${type}.${member}`);
            return [...imported, qualify(type, member)];
        }
        return shadowed?.has(receiver) ? [] : [qualify(ref)];
    }
    if (shadowed?.has(receiver))
        return [];
    const names = [];
    for (let depth = containers.length; depth >= 0; depth--)
        names.push(qualify(...containers.slice(0, depth), ref));
    if (member)
        names.push(ref);
    return names;
}
export function parseOther(files, recoverCpp = false, emit, semantic) {
    const result = { steps: [], links: [], entries: [], logic: [], fields: [], diagnostics: [] };
    const symbols = new Map();
    const fileLocal = new Set();
    const references = [];
    const ordinals = new Map();
    definitions(files, result.diagnostics, fn => {
        const { file, name, node, scope } = fn;
        const { language, module, containers, wrappers } = scope;
        const label = [module, ...containers, name].join(language === "cpp" ? "::" : ".");
        const ordinal = ordinals.get(file) ?? 0;
        ordinals.set(file, ordinal + 1);
        const id = `poly:${language}:${file}:${ordinal}`;
        const owner = { id, kind: "action", label, scope, fields: [], opens: `logic:${id}`, source: source(file, node) };
        result.steps.push(owner);
        const key = `${language}:${label}`;
        symbols.set(key, symbols.has(key) ? null : owner);
        if (name === "main" && (language === "java" ? /\bstatic\b/.test(node.firstNamedChild?.text ?? "")
            : !containers.length && (language === "python" || module === file))) {
            result.entries.push(owner);
        }
        const shadowed = localBindings(fn.node);
        if (language === "python") {
            fileLocal.add(owner);
            // A closure calling a captured parameter must not resolve a module
            // function of the same name (common in decorator factories).
            for (const binding of shadowed)
                symbols.set(`${key}.${binding}`, null);
            for (const wrapper of wrappers)
                references.push({ owner, names: candidates(fn, wrapper) });
        }
        else if (language === "cpp" && !containers.length && children(node).some(n => n.type === "storage_class_specifier" && n.text === "static")) {
            fileLocal.add(owner);
        }
        result.logic.push(logicFlow(fn, owner, result, references, shadowed));
    }, recoverCpp, (file, root) => {
        if (emit)
            collectBindings(file, root, emit, localBindings);
        if (!semantic)
            return;
        const language = otherLanguage(file);
        if (language === "cpp")
            cppSymbols(semantic, file, root);
        else
            managedSymbols(semantic, file, root, language);
        // Give closures their own bodies without changing named function ordinals
        // or inferring a call from the act of constructing the closure.
        for (const node of root.descendantsOfType(["lambda", "lambda_expression"])) {
            const body = node?.childForFieldName("body");
            if (!node || !body)
                continue;
            const owner = lambdaOwner(file, language, node);
            result.logic.push(logicFlow({ file, text: files.get(file), node, body, scope: owner.scope, name: owner.label,
                classDepths: [], allowIntegerReturn: false }, owner, result, [], new Set()));
        }
        semantic.syntax(file);
    });
    const targets = new Map();
    for (const { owner, step, names } of references) {
        for (const name of names) {
            const target = symbols.get(`${owner.scope.language}:${name}`);
            if (target === undefined)
                continue;
            if (!target || (fileLocal.has(target) && owner.source.file !== target.source.file))
                break;
            const [from, to, label] = step ? [owner.id, target.id, "calls"] : [target.id, owner.id, "wraps"];
            result.links.push({ id: `poly:link:${result.links.length}`, from, to, label });
            if (step) {
                const ids = targets.get(step) ?? new Set();
                ids.add(target.opens);
                targets.set(step, ids);
            }
            break;
        }
    }
    for (const [step, ids] of targets)
        if (ids.size === 1)
            step.opens = [...ids][0];
    return result;
}
