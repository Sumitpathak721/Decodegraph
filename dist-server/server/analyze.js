import ts from "typescript";
import { sensitiveName } from "../shared.js";
import { projections } from "./projections.js";
import { connect, logicLabel, loopConstant, loopPaths, otherLanguage, parseOther, sensitive } from "./polyglot.js";
import { extraLanguage, parseExtra } from "./extraLanguages.js";
import { parseWindows, windowsFile } from "./windowsScripts.js";
import { buildFile, buildGraph } from "./buildGraph.js";
import { domFile, ejsFile, ejsSource, parseDom } from "./dom.js";
import { scriptLanguage } from "./extensions.js";
import { ipcFlows } from "./ipc.js";
import { reactExperiences } from "./experiences.js";
import { desktopExperiences } from "./desktopExperiences.js";
import { nativeExperiences } from "./nativeExperiences.js";
import { parseXml, xmlActions, xmlFile } from "./xml.js";
import { userActions } from "./userActions.js";
import { SemanticBuilder } from "./semantics.js";
import { scriptDecorators, scriptSymbols } from "./scriptSymbols.js";
export function actionAnalysis(files, diagnostics, recoverCpp = false, semantic) {
    const bindings = [];
    let truncated = false;
    const emit = (action) => {
        if (bindings.length < 512)
            bindings.push(action);
        else
            truncated = true;
    };
    const parts = [parseOther(files, recoverCpp, emit, semantic), parseExtra(files, emit, semantic), parseWindows(files, emit)];
    xmlActions(files, emit);
    if (truncated)
        diagnostics.push("User action scan limited to 512 bindings. Open a smaller folder for more traces.");
    return { parts, actions: bindings.length ? userActions(bindings, parts.flatMap(p => p.logic)) : [] };
}
function languageOf(file) {
    const language = scriptLanguage(file) ?? otherLanguage(file) ?? extraLanguage(file);
    if (language)
        return language;
    if (buildFile(file))
        return /(?:CMakeLists\.txt|\.cmake)$/i.test(file) ? "cmake" : "dotnet";
    if (windowsFile(file))
        return /\.psm?1$/i.test(file) ? "powershell" : "cmd";
    if (ejsFile.test(file))
        return "javascript";
    if (domFile(file))
        return /\.css$/i.test(file) ? "css" : "html";
    if (xmlFile(file))
        return "xml";
}
export function supportedFile(file) {
    return !!languageOf(file);
}
export function semanticBuilder(files, overview = false) {
    return new SemanticBuilder(files, file => languageOf(file) ?? "unknown", overview);
}
export function systemDiagrams(files, diagnostics, logic, semantic) {
    return [...buildGraph(files, diagnostics, logic === undefined, semantic), ...ipcFlows(files, diagnostics, logic ?? [])];
}
function callable(node) {
    return (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
        || ts.isConstructorDeclaration(node) || ts.isAccessor(node)) && !!node.body;
}
// A synthetic function isolates each template's locals and gives top-level
// control flow the same analysis as a JS function. Never invoke it.
const templateStart = "()=>{", templateEnd = "\n}";
function source(node) {
    const file = node.getSourceFile();
    const start = node.getStart(file);
    const line = file.getLineAndCharacterOfPosition(start).line + 1;
    if (!ejsFile.test(file.fileName))
        return { file: file.fileName, start, end: node.end, line };
    const offset = templateStart.length;
    return { file: file.fileName, start: Math.max(0, start - offset), line,
        end: Math.min(node.end, file.text.length - templateEnd.length) - offset };
}
// Limit TypeScript's module resolution to this snapshot, including for JS imports.
export function programFor(files) {
    const options = {
        allowJs: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest,
        allowNonTsExtensions: true, // Roots are explicitly filtered below, including mixed-case suffixes.
        module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        moduleDetection: ts.ModuleDetectionKind.Force, noLib: true, types: [], strictNullChecks: true,
    };
    const sources = new Map();
    for (const [file, text] of files) {
        if (scriptLanguage(file))
            sources.set(file, ts.createSourceFile(file, text, options.target, true));
        else if (ejsFile.test(file)) {
            const script = ejsSource(text, "script");
            if (script?.trim())
                sources.set(file, ts.createSourceFile(file, templateStart + script + templateEnd, options.target, true, ts.ScriptKind.JS));
        }
    }
    return ts.createProgram([...sources.keys()], options, {
        getSourceFile: file => sources.get(file), getDefaultLibFileName: () => "",
        getCurrentDirectory: () => "", getCanonicalFileName: file => file,
        useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
        fileExists: file => sources.has(file), readFile: file => sources.get(file)?.text,
        writeFile: () => { },
    });
}
export function isDecimal(value) {
    return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
}
const relational = ["<", "<=", ">", ">="];
const equality = ["===", "!=="];
const comparisons = [...relational, ...equality];
const adjacentOperators = new Set([...comparisons, "==", "!=", "in", "instanceof"]);
function comparisonOptions(expr) {
    // Equality binds less tightly than relational operators. Switching families
    // in a === b < c could change the tree without a syntax error.
    const chained = [expr.parent, expr.left, expr.right].some(node => ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
        || (ts.isBinaryExpression(node) && adjacentOperators.has(node.operatorToken.getText())));
    if (!chained)
        return comparisons;
    return relational.includes(expr.operatorToken.getText()) ? relational : equality;
}
const endpoint = /^(?:\/|\.{1,2}\/|[a-z][\w+.-]*:)/i;
const structural = /^(?:method|headers|url|path|key|endpoint)$/i;
function routeMethod(call) {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && /^(?:app|router|server)$/.test(callee.expression.text)
        && /^(?:get|post|put|patch|delete|options|head)$/.test(callee.name.text)) {
        return callee.name.text.toUpperCase();
    }
}
function functionName(node) {
    if (ts.isConstructorDeclaration(node))
        return "constructor";
    if (ts.isAccessor(node) && ts.isIdentifier(node.name)) {
        return `${ts.isGetAccessorDeclaration(node) ? "get" : "set"} ${node.name.text}`;
    }
    const parent = node.parent;
    if (ts.isExpressionStatement(parent) && ejsFile.test(node.getSourceFile().fileName)
        && ts.isSourceFile(parent.parent))
        return "EJS scriptlets";
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
        return parent.name.text;
    const name = ts.isPropertyDeclaration(parent) ? parent.name : node.name;
    if (name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)))
        return name.text;
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent))
        return `${parent.parent.name.getText()} handler`;
    if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        if (ts.isIdentifier(callee))
            return `${callee.text} callback`;
        if (ts.isPropertyAccessExpression(callee)) {
            const prefix = ts.isIdentifier(callee.expression) ? `${callee.expression.text}.` : "";
            return `${prefix}${callee.name.text} callback`;
        }
    }
    return `Anonymous function (line ${source(node).line})`;
}
function editable(node) {
    if (ts.isNumericLiteral(node) && isDecimal(node.getText())) {
        return { kind: "number", value: node.getText() };
    }
    if (ts.isStringLiteral(node) && !endpoint.test(node.text) && !sensitive(node.text)
        && !ts.isExpressionStatement(node.parent))
        return { kind: "string", value: node.text };
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
        return { kind: "boolean", value: node.getText() };
    }
    if (ts.isBinaryExpression(node.parent) && node === node.parent.operatorToken && comparisons.includes(node.getText())) {
        return { kind: "operator", value: node.getText(), options: comparisonOptions(node.parent) };
    }
}
// Only descend into values, never names, structural strings, types or a
// nested function's body. Nested functions receive their own logic flow.
function valueFields(root, add) {
    function visit(node) {
        if (ts.isFunctionLike(node) || ts.isTypeNode(node) || ts.isClassLike(node)
            || ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)
            || ts.isComputedPropertyName(node) || ts.isElementAccessExpression(node)
            || ts.isTemplateExpression(node) || ts.isTaggedTemplateExpression(node))
            return;
        // TypeScript represents -2 as a prefix expression containing positive 2.
        if (ts.isPrefixUnaryExpression(node)
            && (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken))
            return;
        if (ts.isPropertyAssignment(node)) {
            if (!structural.test(node.name.getText().replace(/['"]/g, "")))
                visit(node.initializer);
            return;
        }
        if (ts.isVariableDeclaration(node)) {
            if (node.initializer && !structural.test(node.name.getText()))
                visit(node.initializer);
            return;
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            const name = node.expression.getText();
            if (ts.isCallExpression(node) && routeMethod(node))
                return;
            if (/^(?:import|require|fetch|window\.fetch|URL|require\.resolve)$/.test(name))
                return;
        }
        const field = editable(node);
        if (field)
            add(node, field);
        ts.forEachChild(node, visit);
    }
    visit(root);
}
function className(node) {
    if (node.name)
        return node.name.text;
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
        return parent.name.text;
}
function jsScope(node) {
    const file = node.getSourceFile().fileName;
    const containers = [];
    for (let n = node.parent; n; n = n.parent) {
        if (callable(n))
            containers.unshift(functionName(n));
        else if (ts.isClassLike(n)) {
            const name = className(n);
            if (name)
                containers.unshift(name);
        }
        else if (ts.isModuleDeclaration(n))
            containers.unshift(n.name.text);
    }
    const wrappers = scriptDecorators(node);
    return { language: scriptLanguage(file) ?? "javascript", module: file, containers, wrappers };
}
function mayBreakLoop(node) {
    if (ts.isBreakStatement(node))
        return !node.label;
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isIterationStatement(node, false)
        || ts.isSwitchStatement(node))
        return false;
    return !!ts.forEachChild(node, mayBreakLoop);
}
function* protectedValues(root, maskNumbers) {
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        const number = ts.isNumericLiteral(node) || ts.isBigIntLiteral(node);
        if (node.pos >= root.getStart() && node.pos < node.getStart()
            && node.getSourceFile().text.slice(node.pos, node.getStart()).includes("/")) {
            yield [node.pos, node.getStart()];
        }
        if (ts.isTemplateExpression(node) || ts.isJsxText(node)
            || (ts.isLiteralExpression(node) && (!number || maskNumbers || sensitive(node.getText())))) {
            yield [node.getStart(), node.end];
            continue;
        }
        const children = node.getChildren();
        for (let i = children.length - 1; i >= 0; i--)
            stack.push(children[i]);
    }
}
function logicFlow(fn, owner, fields, report, inspect, template) {
    const name = [...owner.scope.containers, owner.label].join(".");
    const flow = { id: owner.opens, kind: "logic", scope: owner.scope, name: `${name} · ${owner.source.file}`, steps: [], edges: [] };
    // An if inside a callback in an outer condition must not create overlapping wrappers.
    const nestedTest = ts.findAncestor(fn, n => !!n.parent && ts.isIfStatement(n.parent) && n.parent.expression === n);
    function step(node, kind, incoming, title) {
        const span = source(node);
        let text = node.getText();
        // A separator synthesized in the closing EJS delimiter is not source.
        if (template && text.endsWith(";") && template[span.end - 1] !== ";") {
            text = text.slice(0, -1).trimEnd();
            span.end = span.start + text.length;
        }
        const hidden = sensitive(owner.label) || sensitive(text);
        const label = title ?? logicLabel(text, node.getStart(), hidden || template ? protectedValues(node, sensitiveName.test(owner.label) || sensitiveName.test(text)) : undefined);
        const id = `${flow.id}:${flow.steps.length}`;
        const current = { id, label, source: span, scope: owner.scope, kind, fields: [] };
        if (hidden && !title)
            current.restricted = true;
        flow.steps.push(current);
        connect(flow, id, incoming);
        if (!title) {
            if (!template && !hidden && kind !== "unknown")
                valueFields(node, (part, field) => {
                    const key = `${id}:v${current.fields.length}`;
                    const span = source(part);
                    const name = field.kind === "operator" ? "Comparison" : `Value ${current.fields.length + 1}`;
                    fields.push({ id: key, label: `${name} · ${owner.label}:${span.line}`, ...span, ...field });
                    current.fields.push(key);
                    owner.fields.push(key);
                });
            inspect(node, current);
        }
        return current;
    }
    // A pending edge represents a path that can still reach the next statement.
    // Returns/throws consume that path; a join only receives live predecessors.
    function walk(node, incoming, jump) {
        if (ts.isBlock(node)) {
            for (const statement of node.statements) {
                if (!incoming.length)
                    break;
                incoming = walk(statement, incoming, jump);
            }
            return incoming;
        }
        if (ts.isWhileStatement(node) || (ts.isForStatement(node) && !node.initializer && !node.incrementor)) {
            const test = ts.isWhileStatement(node) ? node.expression : node.condition;
            const constant = loopConstant(test?.getText());
            // Flipping a constant could remove other source fields on reanalysis.
            const title = !test ? "Loop (no condition)" : constant !== undefined ? test.getText() : undefined;
            const head = step(test ?? node.getFirstToken(), "decision", incoming, title);
            return loopPaths(flow, head, constant, (enter, inner) => walk(node.statement, enter, inner));
        }
        if (jump && (ts.isBreakStatement(node) || ts.isContinueStatement(node)) && !node.label) {
            return jump(step(node, "action", incoming), ts.isBreakStatement(node) ? "Break" : "Continue");
        }
        if (ts.isIfStatement(node)) {
            const test = node.expression;
            const decision = step(test, "decision", incoming);
            const key = `${decision.id}:invert`;
            const allowed = !template && !nestedTest && !sensitive(test.getText()) && !sensitive(owner.label);
            if (allowed)
                fields.push({ id: key, ...source(test), label: "Invert condition", kind: "invert", value: "false" });
            const branch = (label) => [{ from: decision.id, label, ...(allowed ? { field: key } : {}) }];
            const yes = walk(node.thenStatement, branch("Yes"), jump);
            const no = node.elseStatement ? walk(node.elseStatement, branch("No"), jump) : branch("No");
            return [...yes, ...no];
        }
        if (ts.isFunctionDeclaration(node) || ts.isTypeAliasDeclaration(node)
            || ts.isInterfaceDeclaration(node) || ts.isEmptyStatement(node))
            return incoming;
        const terminal = ts.isReturnStatement(node) || ts.isThrowStatement(node) || node === fn.body;
        const opaque = !terminal && !ts.isExpressionStatement(node) && !ts.isVariableStatement(node);
        if (opaque)
            report(node, `Control flow not expanded: ${ts.SyntaxKind[node.kind]}`);
        const part = template && ts.isExpressionStatement(node) && ts.isParenthesizedExpression(node.expression)
            && template[node.getStart() - templateStart.length] !== "("
            ? node.expression.expression : node;
        const current = step(part, opaque ? "unknown" : terminal ? "result" : "action", incoming);
        if (opaque && jump && mayBreakLoop(node))
            return jump(current, "Possible break");
        return terminal ? [] : [{ from: current.id }];
    }
    const start = step(fn, "entry", [], owner.label);
    const pending = walk(fn.body, [{ from: start.id }]);
    if (pending.length)
        step(fn.body, "result", pending, "End");
    return flow;
}
function requestKey(call) {
    const [url, options] = call.arguments;
    if (!url || !ts.isStringLiteralLike(url) || !/^\/(?!\/)/.test(url.text))
        return;
    let method = "GET";
    if (options) {
        if (!ts.isObjectLiteralExpression(options))
            return;
        for (const prop of options.properties) {
            if (!prop.name || ts.isComputedPropertyName(prop.name))
                return;
            if (prop.name.getText().replace(/['"]/g, "") !== "method")
                continue;
            if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteralLike(prop.initializer))
                return;
            method = prop.initializer.text.toUpperCase();
        }
    }
    return `${method} ${url.text.split(/[?#]/, 1)[0]}`;
}
export function analyze(files, program = programFor(files), recoverCpp = false) {
    const checker = program.getTypeChecker();
    const semantic = semanticBuilder(files);
    const diagnostics = [];
    const fields = [];
    const steps = [];
    const links = [];
    const functions = new Map();
    const jsMethods = new Set();
    const registrations = new Map();
    const attributes = [];
    const routes = new Map();
    const events = new Map();
    function report(node, message) {
        const { file, line } = source(node);
        diagnostics.push(`${file}:${line}: ${message}`);
    }
    function link(from, to, label) {
        links.push({ id: `link:${links.length}`, from: from.id, to: to.id, label });
    }
    function add(node, id, label, kind) {
        const step = { id, label, kind, source: source(node), scope: jsScope(node), fields: [] };
        steps.push(step);
        return step;
    }
    function resolve(expr) {
        if (!expr)
            return;
        if (callable(expr))
            return functions.get(expr);
        if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr))
            return resolve(expr.expression);
        if (!ts.isIdentifier(expr) && !ts.isPropertyAccessExpression(expr))
            return;
        let symbol = checker.getSymbolAtLocation(expr);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol);
        const declaration = symbol?.valueDeclaration;
        if (!declaration)
            return;
        if (callable(declaration))
            return functions.get(declaration);
        if (ts.isVariableDeclaration(declaration) && declaration.initializer && callable(declaration.initializer)) {
            return functions.get(declaration.initializer);
        }
    }
    // Register declarations before resolving references (hoisting, forward
    // references and local imports). IDs use syntax order, not character offsets.
    for (const file of program.getSourceFiles()) {
        const template = ejsFile.test(file.fileName);
        const errors = program.getSyntacticDiagnostics(file);
        if (errors.length) {
            const end = file.text.length - (template ? templateEnd.length : 0);
            const line = file.getLineAndCharacterOfPosition(Math.min(errors[0].start ?? 0, end)).line + 1;
            diagnostics.push(`${file.fileName}:${line}: Syntax error TS${errors[0].code}; ${template ? "EJS scriptlets" : "file"} skipped.`);
            continue;
        }
        let ordinal = 0, special = 0;
        function collect(node) {
            if (callable(node)) {
                const index = ts.isConstructorDeclaration(node) || ts.isAccessor(node) ? `member:${special++}` : ordinal++;
                const id = `fn:${file.fileName}:${index}`;
                const step = add(node, id, functionName(node), "action");
                step.opens = `logic:${id}`;
                functions.set(node, step);
                // Containers also include namespaces and enclosing functions. Only
                // direct class members (including function fields) belong to a class.
                const owner = ts.isPropertyDeclaration(node.parent) ? node.parent.parent : node.parent;
                if (ts.isClassLike(owner) && className(owner))
                    jsMethods.add(step);
            }
            else if (!template && ts.isCallExpression(node)) {
                const method = routeMethod(node);
                if (method)
                    registrations.set(node, method);
            }
            else if (!template && ts.isJsxAttribute(node) && /^on[A-Z]/.test(node.name.getText())) {
                attributes.push(node);
            }
            ts.forEachChild(node, collect);
        }
        collect(file);
    }
    function entry(node, id, label, handler) {
        const target = resolve(handler);
        const step = add(node, id, label, target ? "entry" : "unknown");
        if (target) {
            link(step, target, "handles");
            step.opens = target.opens;
        }
        else
            report(node, `Unresolved handler: ${label}`);
        return step;
    }
    const api = [];
    for (const [call, method] of registrations) {
        const [path, handler] = call.arguments;
        const id = `route:${api.length}`;
        if (!path || !ts.isStringLiteralLike(path) || !path.text.startsWith("/") || /[:*?]/.test(path.text)) {
            report(call, `Unresolved ${method} route: expected a literal path.`);
            api.push(add(call, id, `${method} (dynamic path)`, "unknown"));
            continue;
        }
        const key = `${method} ${path.text}`;
        const route = entry(call, id, key, call.arguments.length === 2 ? handler : undefined);
        api.push(route);
        const candidates = routes.get(key) ?? [];
        candidates.push(route);
        routes.set(key, candidates);
    }
    for (const attr of attributes) {
        const value = attr.initializer;
        const label = `<${attr.parent.parent.tagName.getText()}> ${attr.name.getText()}`;
        const handler = value && ts.isJsxExpression(value) ? value.expression : undefined;
        events.set(attr, entry(attr, `event:${events.size}`, label, handler));
    }
    function inspect(owner, root, current) {
        const targets = new Set();
        function connect(node, target, label) {
            if (!target) {
                report(node, `Unresolved ${label}`);
                target = add(node, `unknown:${links.length}`, `Unresolved ${label}`, "unknown");
            }
            link(owner, target, label);
            if (target.opens)
                targets.add(target.opens);
        }
        function visit(node) {
            if (ts.isFunctionLike(node) || ts.isTypeNode(node))
                return;
            if (ts.isJsxAttribute(node) && events.has(node)) {
                connect(node, events.get(node), "event");
                return;
            }
            if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
                if (/^[A-Z]/.test(node.tagName.getText()))
                    connect(node, resolve(node.tagName), "component");
            }
            if (ts.isCallExpression(node)) {
                const callee = node.expression.getText();
                if (registrations.has(node))
                    return;
                const direct = resolve(node.expression);
                if (direct)
                    connect(node, direct, "calls");
                else if (callee === "fetch" || callee === "window.fetch") {
                    const key = requestKey(node);
                    const candidates = key && routes.get(key);
                    const match = candidates && candidates.length === 1 ? candidates[0] : undefined;
                    connect(node, match, key ?? "fetch (dynamic or external request)");
                }
                else if (ts.isIdentifier(node.expression) && !/^(?:require|String|Number|Boolean|parseInt|parseFloat)$/.test(callee)) {
                    connect(node, undefined, `call: ${callee}`);
                }
                const callback = ts.isPropertyAccessExpression(node.expression)
                    && /^(?:map|forEach|reduce|some|every|filter|find|then|catch|finally)$/.test(node.expression.name.text);
                node.arguments.forEach((arg, index) => {
                    if (callable(arg) || (callback && index === 0 && ts.isIdentifier(arg)))
                        connect(arg, resolve(arg), "callback");
                });
            }
            ts.forEachChild(node, visit);
        }
        visit(root);
        if (targets.size === 1)
            current.opens = [...targets][0];
    }
    const logic = [];
    for (const [fn, owner] of functions) {
        const template = ejsFile.test(owner.source.file) ? files.get(owner.source.file) : undefined;
        logic.push(logicFlow(fn, owner, fields, report, (node, step) => inspect(owner, node, step), template));
    }
    const entries = events.size ? [...events.values()] : api;
    scriptSymbols(semantic, program, source);
    const experiences = reactExperiences(program, events, logic);
    experiences.push(...desktopExperiences(files));
    const { parts, actions } = actionAnalysis(files, diagnostics, recoverCpp, semantic);
    experiences.push(...actions);
    for (const part of [...parts, parseDom(files, experiences), parseXml(files)]) {
        for (const step of part.steps)
            steps.push(step);
        for (const link of part.links)
            links.push(link);
        for (const field of part.fields)
            fields.push(field);
        for (const flow of part.logic)
            logic.push(flow);
        for (const entry of part.entries)
            entries.push(entry);
        for (const note of part.diagnostics)
            diagnostics.push(note);
    }
    const flows = [...projections(steps, links, entries, diagnostics, jsMethods), ...systemDiagrams(files, diagnostics, logic, semantic), ...logic];
    // A section alone cannot resolve a repository-wide native dispatch.
    if (!recoverCpp)
        experiences.push(...nativeExperiences(files, flows, diagnostics));
    if (!flows.length)
        diagnostics.push("No supported functions, routes or events found.");
    return { flows, fields, diagnostics, experiences, semantic: semantic.finish(flows, diagnostics) };
}
