import ts from "typescript";
import { programFor } from "./analyze.js";
import { scriptLanguage } from "./extensions.js";
const identifier = /^[A-Za-z_$][\w$]*$/;
// Bound both the graph searches and the options serialized for every step.
const maxInsertTargets = 64;
// Only ordinary, hoisted functions in this file. An overload, merge, import
// or shadowing binding must never be selected just because its name matches.
function targets(file, checker) {
    const names = new Map();
    for (const fn of file.statements) {
        if (!ts.isFunctionDeclaration(fn) || !fn.name || !fn.body || fn.parameters.length
            || fn.typeParameters || fn.asteriskToken || fn.modifiers?.some(mod => mod.kind !== ts.SyntaxKind.ExportKeyword && mod.kind !== ts.SyntaxKind.DefaultKeyword))
            continue;
        const name = fn.name.getText(file);
        if (!identifier.test(name) || /^(?:await|yield|eval|arguments|let)$/.test(name))
            continue;
        // A call whose label would be redacted cannot be reviewed or undone.
        if (/password|passwd|secret|token|api_?key|private_?key|credential|authorization|cookie|[\w]{32,}/i.test(name))
            continue;
        const symbol = checker.getSymbolAtLocation(fn.name);
        if (symbol?.declarations?.length === 1 && symbol.valueDeclaration === fn)
            names.set(name, fn);
    }
    return names;
}
function anchor(node) {
    return ts.isVariableStatement(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node)
        || (ts.isExpressionStatement(node) && !ts.isStringLiteral(node.expression));
}
function removable(node, names, checker) {
    if (!ts.isExpressionStatement(node) || !ts.isBlock(node.parent))
        return;
    const call = node.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)
        || call.arguments.length || call.typeArguments || call.questionDotToken)
        return;
    const name = call.expression.text;
    if (!names.has(name) || checker.getSymbolAtLocation(call.expression)?.valueDeclaration !== names.get(name)
        || !/^[\w$]+[ \t]*\([ \t]*\)[ \t]*;?$/.test(node.getText()))
        return;
    if (/@ts-|eslint-|prettier-|#__PURE__|@__PURE__/.test(node.getSourceFile().text.slice(node.pos, node.getStart())))
        return;
    // Deleting the separator can join two previously independent expressions
    // via ASI, or turn an ordinary string into a function directive.
    const siblings = node.parent.statements;
    const index = siblings.indexOf(node);
    const next = siblings[index + 1];
    if (next && ts.isExpressionStatement(next)) {
        if (ts.isStringLiteral(next.expression))
            return;
        if (index && !siblings[index - 1].getText().endsWith(";") && !/^[A-Za-z_$]/.test(next.getText()))
            return;
    }
    return name;
}
function directTarget(call, checker) {
    const symbol = checker.getSymbolAtLocation(call.expression);
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isFunctionLike(declaration.initializer)) {
        return declaration.initializer;
    }
    // Use the implementation rather than an overload signature. The resolved
    // signature also handles aliases and parenthesized calls.
    return symbol?.declarations?.find(d => ts.isFunctionLike(d) && "body" in d && d.body)
        ?? checker.getResolvedSignature(call)?.declaration;
}
function reachableFrom(fn, calls) {
    const reached = new Set([fn]);
    // Set iteration includes newly added nodes and visits each only once.
    for (const caller of reached) {
        for (const callee of calls.get(caller) ?? [])
            reached.add(callee);
    }
    return reached;
}
function eachSite(program, visit) {
    const checker = program.getTypeChecker();
    for (const file of program.getSourceFiles()) {
        if (file.isDeclarationFile || !scriptLanguage(file.fileName) || program.getSyntacticDiagnostics(file).length)
            continue;
        const candidates = targets(file, checker);
        if (!candidates.size)
            continue;
        const allowInsertion = candidates.size <= maxInsertTargets;
        const calls = new Map();
        const statements = [];
        // Include destructuring writes, but changing a property doesn't rebind
        // the function. Be conservative on ambiguous assignment patterns.
        function exclude(target, declaration = false) {
            if (ts.isIdentifier(target)) {
                const fn = candidates.get(target.text);
                if (fn && (declaration || checker.resolveName(target.text, target, ts.SymbolFlags.Value, false)?.valueDeclaration === fn)) {
                    candidates.delete(target.text);
                }
            }
            else if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) {
                ts.forEachChild(target, child => exclude(child, declaration));
            }
        }
        function collect(node, owner) {
            if (ts.isFunctionLike(node))
                owner = node;
            if (allowInsertion && owner && ts.isCallExpression(node)) {
                const target = directTarget(node, checker);
                if (target?.getSourceFile() === file) {
                    const outgoing = calls.get(owner) ?? [];
                    outgoing.push(target);
                    calls.set(owner, outgoing);
                }
            }
            // JS permits reassignment even when the checker still resolves the
            // identifier to the original function. Don't offer such a target.
            if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
                && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                exclude(node.left);
            }
            else if (ts.isPostfixUnaryExpression(node) || (ts.isPrefixUnaryExpression(node)
                && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))) {
                exclude(node.operand);
            }
            else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
                if (!ts.isVariableDeclarationList(node.initializer))
                    exclude(node.initializer);
            }
            else if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) {
                for (const declaration of node.declarationList.declarations)
                    exclude(declaration.name, true);
            }
            else if ((ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && ts.isSourceFile(node.parent) && node.name) {
                exclude(node.name, true);
            }
            if (owner && anchor(node) && ts.isBlock(node.parent))
                statements.push({ node, owner });
            ts.forEachChild(node, child => collect(child, owner));
        }
        collect(file);
        const insertions = allowInsertion
            ? [...candidates].map(([name, fn]) => ({ name, fn, reached: reachableFrom(fn, calls) })) : [];
        for (const { node, owner } of statements) {
            if (ts.findAncestor(node, n => ts.isWithStatement(n)
                || (!!n.parent && ts.isIfStatement(n.parent) && n.parent.expression === n)))
                continue;
            const options = [];
            for (const { name, fn, reached } of insertions) {
                if (reached.has(owner) || (fn.pos <= node.pos && node.end <= fn.end))
                    continue;
                const symbol = checker.resolveName(name, node, ts.SymbolFlags.Value, false);
                if (symbol?.valueDeclaration === fn && symbol.declarations?.length === 1)
                    options.push(name);
            }
            const remove = removable(node, candidates, checker);
            if (options.length || remove)
                visit({ node, options, remove });
        }
    }
}
function removalLabel(name, line) {
    return `Remove ${name}() on line ${line}`;
}
export function addCallFields(program, logic, fields) {
    const steps = new Map();
    for (const flow of logic) {
        if (flow.kind !== "logic")
            continue;
        for (const step of flow.steps) {
            if ((step.kind !== "action" && step.kind !== "result") || step.restricted)
                continue;
            steps.set(`${step.source.file}:${step.source.start}`, step);
        }
    }
    eachSite(program, ({ node, options, remove }) => {
        const step = steps.get(`${node.getSourceFile().fileName}:${node.getStart()}`);
        if (!step || step.source.end !== node.end)
            return;
        const { source } = step;
        if (options.length) {
            step.insertCall = `${step.id}:insertCall`;
            fields.push({ ...source, id: step.insertCall, kind: "insertCall", value: "", options,
                label: `Insert a call before line ${source.line}` });
        }
        if (remove) {
            step.callEdit = `${step.id}:removeCall`;
            fields.push({ ...source, id: step.callEdit, kind: "removeCall", value: "false", options: ["true"],
                label: removalLabel(remove, source.line) });
        }
    });
}
function spliceCall(node, insert) {
    const file = node.getSourceFile();
    const { text } = file;
    // Keep leading comments (including next-line directives) on their original statement.
    const start = insert ? ts.getLeadingCommentRanges(text, node.pos)?.[0]?.pos ?? node.getStart() : node.getStart();
    const line = file.getLineAndCharacterOfPosition(start).line;
    const lineStart = file.getLineStarts()[line];
    const prefix = text.slice(lineStart, start);
    const indented = /^[ \t]*$/.test(prefix);
    if (insert) {
        const eol = text.slice(lineStart - 2, lineStart) === "\r\n" ? "\r\n" : "\n";
        const semi = !indented || node.getText().endsWith(";") || !/[A-Za-z_$]/.test(text[node.getStart()]);
        return text.slice(0, start) + insert + "()" + (semi ? ";" : "")
            + (indented ? eol + prefix : " ") + text.slice(start);
    }
    const nextLine = file.getLineStarts()[line + 1];
    if (indented && nextLine && /^[ \t]*\r?\n$/.test(text.slice(node.end, nextLine))) {
        return text.slice(0, lineStart) + text.slice(nextLine);
    }
    return text.slice(0, start) + text.slice(node.end + Number(text[node.end] === " "));
}
export function patchCall(files, field, value) {
    const source = files.get(field.file);
    if (source === undefined || !field.options?.includes(value))
        throw new Error("Invalid call edit");
    const changed = new Map();
    eachSite(programFor(new Map([[field.file, source]])), ({ node, options, remove }) => {
        if (node.getStart() !== field.start || node.end !== field.end
            || node.getSourceFile().getLineAndCharacterOfPosition(field.start).line + 1 !== field.line)
            return;
        if (field.kind === "insertCall" && field.value === "" && options.includes(value)) {
            changed.set(field.file, spliceCall(node, value));
        }
        else if (field.kind === "removeCall" && field.value === "false" && value === "true"
            && remove && field.label === removalLabel(remove, field.line)) {
            changed.set(field.file, spliceCall(node));
        }
    });
    if (!changed.size || programFor(changed).getSyntacticDiagnostics().length)
        throw new Error("Invalid or stale call edit");
    return changed;
}
