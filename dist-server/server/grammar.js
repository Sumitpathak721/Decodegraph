import { fileURLToPath } from "node:url";
import { Language, Parser } from "web-tree-sitter";
import { cppFile, pythonFile } from "./extensions.js";
export function otherLanguage(file) {
    if (pythonFile.test(file))
        return "python";
    if (/\.java$/i.test(file))
        return "java";
    if (cppFile.test(file))
        return "cpp";
}
// Load only bundled grammars, never code or dependencies from the snapshot.
await Parser.init();
const grammars = new Map();
for (const language of ["python", "java", "cpp"]) {
    const url = import.meta.resolve(`tree-sitter-wasms/out/tree-sitter-${language}.wasm`);
    grammars.set(language, await Language.load(fileURLToPath(url)));
}
export function children(node) {
    return node.namedChildren.filter((n) => !!n && !n.isExtra);
}
export function lambdaOwner(file, language, node) {
    const line = node.startPosition.row + 1;
    const id = `lambda:${file}:${node.startIndex}`;
    return { id, kind: "action", label: `Lambda at ${line}:${node.startPosition.column + 1}`,
        scope: { language, module: file, containers: [], wrappers: [] }, fields: [], opens: `logic:${id}`,
        source: { file, line, start: node.startIndex, end: node.endIndex } };
}
export const functions = ["function_definition", "method_declaration", "constructor_declaration", "compact_constructor_declaration"];
export const classes = ["class_definition", "class_declaration", "interface_declaration", "record_declaration",
    "enum_declaration", "class_specifier", "struct_specifier", "union_specifier"];
function syntaxError(root, language) {
    if (root.hasError) {
        let bad = root;
        while (!bad.isError && !bad.isMissing) {
            const child = bad.children.find(n => n?.hasError);
            if (!child)
                break;
            bad = child;
        }
        return bad;
    }
    // This Python grammar accepts an absent indented suite as an empty block.
    if (language === "python")
        return root.descendantsOfType("block").find(n => n && !children(n).length);
}
function moduleName(file, language, root) {
    if (language === "python") {
        return file.replace(pythonFile, "").replace(/[/\\]__init__$/, "").replaceAll(/[/\\]/g, ".");
    }
    if (language === "java") {
        const pkg = children(root).find(n => n.type === "package_declaration");
        if (pkg)
            return children(pkg).at(-1)?.text.replace(/\s/g, "") ?? file;
    }
    return file;
}
export function decorators(node) {
    const parent = node.parent;
    if (parent?.type === "decorated_definition") {
        return children(parent).filter(n => n.type === "decorator").flatMap(n => {
            const expr = n.firstNamedChild;
            const ref = expr?.type === "call" ? expr.childForFieldName("function") : expr;
            // Never include decorator arguments (e.g. routes or credentials).
            return ref && /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(ref.text) ? [ref.text] : [];
        });
    }
    const modifiers = node.firstNamedChild;
    if (modifiers?.type !== "modifiers")
        return [];
    return children(modifiers).flatMap(n => n.childForFieldName("name")?.text ?? []);
}
function functionName(node) {
    const name = node.childForFieldName("name");
    if (name)
        return name.text;
    // C++ names can sit below pointer/reference and function declarators.
    let part = node.childForFieldName("declarator");
    while (part?.type.endsWith("_declarator")) {
        part = part.childForFieldName("declarator") ?? part.firstNamedChild;
    }
    return part?.text.replace(/\s*::\s*/g, "::");
}
function cppIntegerType(type) {
    return type && ["primitive_type", "sized_type_specifier"].includes(type.type)
        && type.text.split(/\s+/).every(word => ["int", "long", "signed", "unsigned"].includes(word));
}
// In a function returning a function pointer the outer parameter list
// describes the returned pointer, not the names in the body.
function directCppDeclarator(node) {
    const decl = node.childForFieldName("declarator");
    const name = decl?.childForFieldName("declarator");
    if (decl?.type === "function_declarator" && name
        && ["identifier", "field_identifier", "qualified_identifier"].includes(name.type)
        && !name.descendantsOfType("template_argument_list").length)
        return decl;
}
// Zero can be a null pointer constant. Only offer comparisons against direct
// integer parameters and fail closed if any local declaration hides the name.
export function cppIntegerParameters(fn) {
    const names = new Set();
    const params = directCppDeclarator(fn.node)?.childForFieldName("parameters");
    if (!params)
        return names;
    for (const param of children(params)) {
        const name = param.childForFieldName("declarator");
        if (name?.type === "identifier" && cppIntegerType(param.childForFieldName("type")))
            names.add(name.text);
    }
    for (const decl of fn.body.descendantsOfType(["declaration", "using_declaration"])) {
        if (!decl || !names.size)
            break;
        const bindings = decl.type === "using_declaration" ? [decl] : decl.childrenForFieldName("declarator");
        for (const binding of bindings) {
            const target = binding?.type === "init_declarator" ? binding.childForFieldName("declarator") : binding;
            for (const id of target?.descendantsOfType("identifier") ?? [])
                if (id)
                    names.delete(id.text);
        }
    }
    return names;
}
function allowsIntegerReturn(language, node, ancestors) {
    if (language === "python") {
        const annotation = node.childForFieldName("return_type");
        return !annotation || annotation.text === "int";
    }
    const type = node.childForFieldName("type");
    if (language === "java") {
        // Java also permits array brackets after the parameter list.
        return type?.type === "integral_type" && ["int", "long"].includes(type.text)
            && !node.childForFieldName("dimensions");
    }
    // In C++ both int f() and int* f() have type `int`. Require a plain
    // function declarator and name, not a pointer/reference or function pointer.
    if (!cppIntegerType(type))
        return false;
    const decl = directCppDeclarator(node);
    return !!decl && !ancestors.some(n => n.type === "template_declaration")
        && !decl.descendantsOfType(["trailing_return_type", "placeholder_type_specifier"]).length;
}
function namespace(node, file) {
    const parts = [];
    for (let n = node; n; n = n.parent) {
        if (n.type === "namespace_definition") {
            parts.unshift(n.childForFieldName("name")?.text.replace(/\s/g, "") ?? `(anonymous:${file})`);
        }
    }
    return parts.join("::");
}
// Tree-sitter can place otherwise clean definitions inside an ERROR or a
// broken function. Only trust complete definitions in declaration contexts.
function isolatedCppFunction(node, body, ancestors) {
    if (node.hasError || body.type !== "compound_statement"
        || !node.childForFieldName("declarator")?.descendantsOfType("function_declarator").length)
        return false;
    return ancestors.every(parent => {
        if (parent.type === "translation_unit")
            return true;
        if (parent.type === "declaration_list" || parent.type === "field_declaration_list") {
            return parent.firstChild?.type === "{" && parent.lastChild?.type === "}"
                && !parent.firstChild.isMissing && !parent.lastChild.isMissing;
        }
        if (parent.type === "namespace_definition" || classes.includes(parent.type)) {
            return !parent.childForFieldName("name")?.hasError;
        }
        return !parent.hasError && ["linkage_specification", "template_declaration", "preproc_if",
            "preproc_ifdef", "preproc_else", "preproc_elif"].includes(parent.type);
    });
}
// Keep trees alive only while indexing the snapshot. Looking up namespace
// declarations first disambiguates ns::Class::method when defined in a .cc.
export function definitions(files, diagnostics, visit, recoverCpp = false, visitRoot) {
    const parser = new Parser();
    const units = [];
    const namespaces = new Set();
    try {
        for (const [file, text] of files) {
            const language = otherLanguage(file);
            if (!language)
                continue;
            const tree = parser.setLanguage(grammars.get(language)).parse(text);
            const error = tree && syntaxError(tree.rootNode, language);
            if (!tree || (error && !(recoverCpp && language === "cpp"))) {
                diagnostics.push(`${file}:${(error?.startPosition.row ?? 0) + 1}: Syntax error (${language}); file skipped.`);
                tree?.delete();
                continue;
            }
            units.push({ file, language, tree, errorLine: error ? error.startPosition.row + 1 : undefined });
            if (language === "cpp") {
                for (const n of tree.rootNode.descendantsOfType("namespace_definition")) {
                    if (!n || n.hasError)
                        continue;
                    const parts = namespace(n, file).split("::");
                    // namespace a::b declares both a and a::b.
                    for (let i = 1; i <= parts.length; i++)
                        namespaces.add(parts.slice(0, i).join("::"));
                }
            }
        }
        for (const { file, language, tree, errorLine } of units) {
            if (!errorLine)
                visitRoot?.(file, tree.rootNode);
            const fallback = moduleName(file, language, tree.rootNode);
            let count = 0;
            for (const node of tree.rootNode.descendantsOfType(functions)) {
                const body = node?.childForFieldName("body");
                if (!node || !body)
                    continue;
                const parts = functionName(node)?.split("::") ?? [];
                const name = parts.pop();
                if (!name)
                    continue;
                const containers = [];
                const classDepths = [];
                const ancestors = [];
                for (let n = node.parent; n; n = n.parent)
                    ancestors.push(n);
                if (errorLine && !isolatedCppFunction(node, body, ancestors))
                    continue;
                for (const parent of ancestors.reverse()) {
                    if (classes.includes(parent.type)) {
                        containers.push(parent.childForFieldName("name")?.text ?? `(anonymous:${parent.startPosition.row + 1})`);
                        classDepths.push(containers.length);
                    }
                    else if (functions.includes(parent.type)) {
                        containers.push(functionName(parent) ?? "(anonymous)");
                    }
                }
                let ns = language === "cpp" ? namespace(node, file) : "";
                while (parts.length) {
                    const prefix = [ns, parts[0]].filter(Boolean).join("::");
                    if (!namespaces.has(prefix))
                        break;
                    ns = prefix;
                    parts.shift();
                }
                containers.push(...parts);
                const scope = { language, module: ns || fallback, containers, wrappers: decorators(node) };
                const allowIntegerReturn = allowsIntegerReturn(language, node, ancestors);
                visit({ file, text: files.get(file), node, body, name, scope, classDepths, allowIntegerReturn });
                count++;
            }
            if (errorLine) {
                const status = count ? `recovered ${count} clean definition${count === 1 ? "" : "s"} (read-only)` : "file skipped";
                diagnostics.push(`${file}:${errorLine}: Syntax error (${language}); ${status}.`);
            }
        }
    }
    finally {
        for (const { tree } of units)
            tree.delete();
        parser.delete();
    }
}
