import { fileURLToPath } from "node:url";
import { posix } from "node:path";
import { Language as Grammar, Parser } from "web-tree-sitter";
import { emptyParsed, sensitiveName } from "../shared.js";
import { children, lambdaOwner } from "./grammar.js";
import { csharpFile } from "./extensions.js";
import { buildLogic, declarations, interfaceSignature, lambdas, nameOf, source } from "./extraLogic.js";
import { extraSymbols } from "./extraSymbols.js";
const dialects = { csharp: "c_sharp", ruby: "ruby", php: "php", go: "go", bash: "bash" };
export function extraLanguage(file) {
    if (csharpFile.test(file))
        return "csharp";
    if (/\.(?:rbw?|ru|rake|gemspec)$/i.test(file) || /(?:^|\/)(?:Gemfile|Rakefile|Podfile|Vagrantfile)$/i.test(file))
        return "ruby";
    if (/\.(?:php[34578]?|phtml)$/i.test(file))
        return "php";
    if (/\.go$/i.test(file))
        return "go";
    if (/\.(?:sh|bash|bashrc|bash_profile|bash_login|bash_logout)$/i.test(file))
        return "bash";
}
// grammar.ts initializes the shared runtime. Only load installed assets.
const grammars = new Map();
for (const [language, grammar] of Object.entries(dialects)) {
    // The older Bash scanner needs a missing runtime import for == and !=.
    const url = language === "bash" ? import.meta.resolve("@vscode/tree-sitter-wasm/wasm/tree-sitter-bash.wasm")
        : import.meta.resolve(`tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`);
    grammars.set(language, await Grammar.load(fileURLToPath(url)));
}
const namespaces = new Set(["namespace_declaration", "file_scoped_namespace_declaration", "namespace_definition", "module"]);
const classes = new Set(["class_declaration", "interface_declaration", "struct_declaration", "record_declaration",
    "trait_declaration", "enum_declaration", "class"]);
const skip = new Set(["php_tag", "text", "text_interpolation", "namespace_use_declaration", "using_directive",
    "package_clause", "import_declaration", "type_declaration", "empty_statement"]);
function symbol(ctx, path, singleton = false) {
    const { language, file } = ctx;
    // Go packages with identical names in different directories are unrelated.
    // Unqualified script functions aren't implicitly imported from other files.
    const domain = language === "go" ? posix.dirname(file)
        : language === "bash" || (!path.includes(".") && !ctx.namespace) ? file : "";
    return JSON.stringify([language, domain, language === "php" ? path.toLowerCase() : path, singleton]);
}
function qualify(...parts) {
    return parts.filter(Boolean).join(".").replace(/::|\\/g, ".");
}
function localSymbol(file, block, name) {
    return JSON.stringify(["csharp-local", file, block, name]);
}
function candidates(ctx, { name, receiver }, blocks) {
    const { language, containers, namespace } = ctx;
    const local = (...parts) => qualify(namespace, ...parts);
    if (language === "go") {
        if (!receiver)
            return [symbol(ctx, local(name))];
        return receiver === ctx.receiver ? [symbol(ctx, local(...containers, name))] : [];
    }
    if (language === "php" && !receiver) {
        return [symbol(ctx, name.startsWith("\\") ? qualify(name.slice(1)) : local(name))];
    }
    if (receiver && !["this", "$this", "self"].includes(receiver)) {
        const singleton = language === "ruby";
        const full = symbol(ctx, qualify(receiver.replace(/^\\/, ""), name), singleton);
        return namespace && !receiver.startsWith("\\") ? [symbol(ctx, local(receiver, name), singleton), full] : [full];
    }
    if (language === "csharp") {
        // A local function is visible throughout its declaring block (including
        // nested functions), never in adjacent blocks or other overloads.
        const keys = receiver ? [] : [...blocks, ...ctx.blocks].map(block => localSymbol(ctx.file, block, name));
        const depth = ctx.classDepth ?? containers.length;
        if (depth)
            keys.push(symbol(ctx, local(...containers.slice(0, depth), name)));
        return keys;
    }
    return [symbol(ctx, local(...containers, name), ctx.singleton)];
}
function indexFile(root, file, language) {
    const result = emptyParsed();
    const symbols = [];
    const references = [];
    const recovering = root.hasError;
    function add(ctx, node, name, body, signature) {
        const script = !name;
        const { namespace, containers, singleton } = ctx;
        const scope = { language, module: namespace || file, containers, wrappers: [] };
        const label = script ? `${file} (top level)` : [scope.module, ...containers, name].join(".");
        const id = `extra:${language}:${file}:${result.steps.length}`;
        const owner = { id, label, kind: script ? "entry" : "action", scope, source: source(file, node), fields: [] };
        result.steps.push(owner);
        if (node.type === "local_function_statement") {
            if (ctx.blocks.length)
                symbols.push([localSymbol(file, ctx.blocks[0], name), owner]);
        }
        else if (!script && node.type !== "property_declaration") {
            symbols.push([symbol(ctx, qualify(namespace, ...containers, name), singleton), owner]);
        }
        if (!signature && !body.length && language !== "ruby")
            return;
        if (script || (language === "go" && !containers.length && (name === "init" || (name === "main" && namespace === "main")))
            || (!signature && language === "csharp" && name === "Main" && node.type === "method_declaration"
                && children(node).some(n => n.type === "modifier" && n.text === "static")))
            result.entries.push(owner);
        owner.opens = `logic:${id}`;
        result.logic.push(buildLogic(owner, node, body, result.diagnostics, (step, call, blocks) => {
            const keys = candidates(ctx, call, blocks);
            if (keys.length)
                references.push({ owner, step, keys });
        }, signature));
    }
    function visit(parent, ctx, top, depth) {
        if (depth > 80 || ctx.namespace.length + ctx.containers.join(".").length > 512)
            throw new RangeError();
        const contract = language === "csharp" && parent.type === "declaration_list" && parent.parent?.type === "interface_declaration";
        if (language === "csharp" && parent.type === "block") {
            ctx = { ...ctx, blocks: [parent.startIndex, ...ctx.blocks] };
        }
        let statements = [];
        function flush() {
            if (statements.length)
                add(ctx, parent, "", statements);
            statements = [];
        }
        for (let node of children(parent)) {
            const global = node.type === "global_statement";
            if (global)
                node = node.firstNamedChild ?? node;
            if (skip.has(node.type) || (node.type === "declare_statement" && node.namedChildCount === 1))
                continue;
            const body = node.childForFieldName("body");
            const name = nameOf(node.childForFieldName("name"));
            const signature = contract && interfaceSignature(node);
            if (signature && name) {
                add(ctx, node, name, [], signature);
            }
            else if (namespaces.has(node.type)) {
                if (recovering && (!name || node.childForFieldName("name")?.hasError || body?.lastChild?.isMissing))
                    continue;
                if (language === "php")
                    flush();
                const sep = language === "ruby" ? "::" : ".";
                const namespace = [ctx.namespace, name].filter(Boolean).join(sep);
                if (language === "php" && !body)
                    ctx = { ...ctx, namespace: name ?? "" };
                else if (body || language === "csharp")
                    visit(body ?? node, { ...ctx, namespace }, language !== "csharp", depth + 1);
            }
            else if (classes.has(node.type)) {
                if (recovering && (node.type !== "interface_declaration" || node.hasError))
                    continue;
                if (body && name)
                    visit(body, { ...ctx, blocks: [], containers: [...ctx.containers, name] }, false, depth + 1);
            }
            else if (recovering) {
                continue;
            }
            else if (declarations.has(node.type)) {
                if (!name)
                    continue;
                const fn = { ...ctx, singleton: node.type === "singleton_method" };
                const receiver = node.childForFieldName("receiver")?.firstNamedChild;
                if (receiver && language === "go") {
                    const type = nameOf(receiver.descendantsOfType("type_identifier")[0]);
                    if (!type)
                        continue;
                    fn.containers = [type];
                    fn.receiver = nameOf(receiver.childForFieldName("name"));
                }
                add(fn, node, name, body ? [body] : []);
                if (body && language === "csharp") {
                    const classDepth = fn.classDepth ?? fn.containers.length;
                    visit(body, { ...fn, classDepth, containers: [...fn.containers, name] }, false, depth + 1);
                }
            }
            else if (top && language !== "go" && (language !== "csharp" || global)) {
                statements.push(node);
                if (global && ["block", "if_statement"].includes(node.type))
                    visit(node, ctx, false, depth + 1);
            }
            else if (language === "csharp" && ["block", "if_statement", "else_clause"].includes(node.type)) {
                visit(node, ctx, false, depth + 1);
            }
        }
        flush();
    }
    const pkg = language === "go" && children(root).find(n => n.type === "package_clause");
    // The top-level C# script scope is distinct from a block at offset zero.
    visit(root, { language, file, namespace: (pkg && nameOf(pkg.firstNamedChild)) || "", containers: [], blocks: [-1] }, true, 0);
    return { result, symbols, references };
}
const routeVerb = /^(?:get|post|put|patch|delete|options|head)$/;
const routePath = /^["']\//;
function clickHandler(right) {
    if (right?.type === "object_creation_expression" && /^(?:System\.)?EventHandler$/.test(nameOf(right.childForFieldName("type")) ?? "")) {
        right = right.childForFieldName("arguments")?.firstNamedChild?.firstNamedChild ?? null;
    }
    if (right?.type === "member_access_expression" && right.childForFieldName("expression")?.type === "this_expression") {
        right = right.childForFieldName("name");
    }
    return right;
}
function collectActions(root, file, language, emit) {
    function add(node, group, title, callback) {
        const name = callback?.type === "identifier" && nameOf(callback);
        const handler = name && name.length < 32 && !sensitiveName.test(name) ? name : undefined;
        let owner = "";
        if (handler && language === "csharp") {
            for (let parent = node.parent; parent; parent = parent.parent) {
                if (!classes.has(parent.type))
                    continue;
                owner = nameOf(parent.childForFieldName("name")) ?? "";
                break;
            }
        }
        emit({ group, title, source: source(file, node), handler, owner: handler ? owner : undefined });
    }
    const prompt = (node) => add(node, "Console", "Enter text");
    const requestInput = (node) => emit({ group: "Web requests", title: "Request input", source: source(file, node), input: true });
    function args(node) {
        const list = node.childForFieldName("arguments");
        return list ? children(list) : [];
    }
    function visit(node, depth, scope) {
        const { type } = node;
        if (depth > 80 || /^(?:string|encapsed_string|interpolation|heredoc_body|interpolated_string_expression)$/.test(type))
            return;
        const field = (key) => node.childForFieldName(key);
        if (language === "csharp") {
            if (type === "invocation_expression") {
                const fn = nameOf(field("function"))?.replace(/^System\./, "");
                if (fn === "Console.ReadKey")
                    add(node, "Console", "Press a key");
                if (fn === "Console.ReadLine" || fn === "Console.Read")
                    prompt(node);
            }
            else if (type === "assignment_expression") {
                const left = field("left");
                if (left?.type === "member_access_expression" && nameOf(left.childForFieldName("name")) === "Click"
                    && children(node).some(n => n.type === "assignment_operator" && n.text === "+=")) {
                    add(node, "Interface", "Click", clickHandler(field("right")));
                }
            }
        }
        else if (language === "go" && type === "call_expression") {
            const fn = nameOf(field("function"));
            if (fn === "http.HandleFunc") {
                const params = args(node);
                if (params.length === 2)
                    add(node, "Web requests", "HTTP request", params[1]);
            }
            else if (/^fmt\.Scan(?:f|ln)?$/.test(fn ?? ""))
                prompt(node);
        }
        else if (language === "ruby") {
            // A bare `gets` is an identifier, including when it denotes a local variable.
            if (declarations.has(type) || type === "class" || type === "module")
                scope = { gets: false };
            if (type === "block" || type === "do_block")
                scope = { ...scope };
            if (type === "identifier" && node.text === "gets") {
                const parent = node.parent;
                if (parent.type.endsWith("_parameters") || (parent.type.endsWith("assignment")
                    && parent.childForFieldName("left")?.id === node.id))
                    scope.gets = true;
                else if (!scope.gets && parent.childForFieldName("method")?.id !== node.id
                    && parent.childForFieldName("name")?.id !== node.id)
                    prompt(node);
            }
            else if (type === "call") {
                const method = nameOf(field("method")) ?? "";
                const receiver = field("receiver");
                if (method === "gets" && (!receiver || /^(?:STDIN|\$stdin|Kernel)$/.test(nameOf(receiver) ?? ""))) {
                    prompt(node);
                }
                else if (!receiver && routeVerb.test(method) && field("block") && routePath.test(args(node)[0]?.text ?? "")) {
                    add(node, "Web requests", `${method.toUpperCase()} request`);
                }
            }
        }
        else if (language === "php") {
            if (type === "assignment_expression") {
                const value = field("right");
                if (value)
                    visit(value, depth + 1, scope);
                return; // Writing a superglobal is not a request read.
            }
            if (type === "variable_name" && /^\$_(?:GET|POST|REQUEST|FILES)$/.test(node.text))
                requestInput(node);
            if (type === "function_call_expression") {
                const fn = nameOf(field("function"))?.toLowerCase().replace(/^\\/, "");
                if (fn === "readline")
                    prompt(node);
                if (fn === "filter_input" && /^INPUT_(?:GET|POST)$/.test(nameOf(args(node)[0]) ?? ""))
                    requestInput(node);
            }
            if (type === "scoped_call_expression" || type === "member_call_expression") {
                const method = nameOf(field("name"))?.toLowerCase() ?? "";
                if (routeVerb.test(method)) {
                    const params = args(node);
                    const route = /^\\?Route$/i.test(nameOf(field("scope")) ?? "")
                        || (/^\$(?:app|router)$/.test(nameOf(field("object")) ?? "") && routePath.test(params[0]?.text ?? ""));
                    if (route && params.length >= 2)
                        add(node, "Web requests", `${method.toUpperCase()} request`);
                }
            }
        }
        else if (language === "bash") {
            // Piped and redirected reads may consume data rather than terminal input.
            if (type === "pipeline" || type === "redirected_statement" || field("redirect"))
                return;
            if (type === "command" && field("name")?.firstNamedChild?.type === "word" && nameOf(field("name")) === "read"
                && !children(node).some(n => n.type === "word" && /^-[a-z]*u/i.test(n.text)))
                prompt(node);
            if (type === "for_statement" && node.firstChild?.type === "select")
                add(node, "Console", "Select an option");
        }
        if (node.namedChildCount)
            for (const child of children(node))
                visit(child, depth + 1, scope);
    }
    visit(root, 0, { gets: false });
}
export function parseExtra(files, emit, semantic) {
    const result = emptyParsed();
    const symbols = new Map();
    const references = [];
    const parser = new Parser();
    let budget = 400_000;
    try {
        for (const [file, text] of files) {
            const language = extraLanguage(file);
            if (!language)
                continue;
            let tree = null;
            try {
                // C# script directives are not C# grammar statements. Preserve offsets
                // without loading a reference or following a #load path.
                const input = /\.(?:csx|cake)$/i.test(file)
                    ? text.replace(/^\uFEFF?[ \t]*#(?:(?:r|load|addin|tool|module|reference|l)\b|!)[^\r\n]*/gm, line => " ".repeat(line.length))
                    : text;
                const deadline = performance.now() + 500;
                tree = parser.setLanguage(grammars.get(language)).parse(input, null, { progressCallback: () => performance.now() > deadline });
                const root = tree?.rootNode;
                if (!root || root.descendantCount > Math.min(60_000, budget))
                    throw new RangeError();
                budget -= root.descendantCount;
                let syntaxError;
                if (root.hasError) {
                    let bad = root;
                    while (!bad.isError && !bad.isMissing) {
                        const child = bad.children.find(n => n?.hasError);
                        if (!child)
                            break;
                        bad = child;
                    }
                    syntaxError = `${file}:${bad.startPosition.row + 1}: Syntax error (${language});`;
                    if (language !== "csharp") {
                        result.diagnostics.push(`${syntaxError} file skipped.`);
                        continue;
                    }
                }
                const unit = indexFile(root, file, language);
                if (syntaxError)
                    result.diagnostics.push(`${syntaxError} ${unit.result.steps.length
                        ? "only clean interface signatures recovered." : "file skipped."}`);
                for (const [key, step] of unit.symbols)
                    symbols.set(key, symbols.has(key) ? null : step);
                references.push(...unit.references);
                result.steps.push(...unit.result.steps);
                result.logic.push(...unit.result.logic);
                result.entries.push(...unit.result.entries);
                result.diagnostics.push(...unit.result.diagnostics);
                if (emit && !syntaxError)
                    collectActions(root, file, language, emit);
                if (semantic && !syntaxError) {
                    extraSymbols(semantic, file, root, language);
                    for (const node of root.descendantsOfType([...lambdas])) {
                        const body = node?.childForFieldName("body");
                        if (!node || !body)
                            continue;
                        const owner = lambdaOwner(file, language, node);
                        result.logic.push(buildLogic(owner, node, [body], result.diagnostics, () => { }));
                    }
                    semantic.syntax(file);
                }
            }
            catch (error) {
                parser.reset();
                result.diagnostics.push(`${file}: ${error instanceof RangeError ? "Analysis limit reached" : "Parser failed"} (${language}).`);
            }
            finally {
                tree?.delete();
            }
        }
    }
    finally {
        parser.delete();
    }
    const targets = new Map();
    for (const { owner, step, keys } of references) {
        for (const key of keys) {
            const target = symbols.get(key);
            if (target === undefined)
                continue;
            if (!target)
                break;
            result.links.push({ id: `extra:link:${result.links.length}`, from: owner.id, to: target.id, label: "calls" });
            if (target.opens) {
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
