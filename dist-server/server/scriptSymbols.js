import ts from "typescript";
import { ejsFile } from "./dom.js";
import { scriptLanguage } from "./extensions.js";
// Follow only transparent wrappers and binding patterns. In obj[key] += x
// the member is read/written, but obj, key and x are all just read.
function mode(node) {
    const p = node.parent;
    if (ts.isBinaryExpression(p) && p.left === node) {
        const op = p.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsToken)
            return "write";
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)
            return "both";
    }
    if (ts.isPostfixUnaryExpression(p) || (ts.isPrefixUnaryExpression(p)
        && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)))
        return "both";
    if (ts.isDeleteExpression(p) || ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === node))
        return "write";
    if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAssertionExpression(p)
        || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p)
        || ts.isSpreadAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === node)
        || (ts.isShorthandPropertyAssignment(p) && p.name === node))
        return mode(p);
    return "read";
}
function valueIdentifier(node) {
    const p = node.parent;
    if (ts.isShorthandPropertyAssignment(p))
        return true;
    if ("name" in p && p.name === node)
        return false;
    if (ts.isBindingElement(p) && p.propertyName === node)
        return false;
    if ((ts.isLabeledStatement(p) && p.label === node) || ts.isBreakStatement(p) || ts.isContinueStatement(p))
        return false;
    if (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p))
        return !/^[a-z]/.test(node.text);
    return !ts.isJsxNamespacedName(p) && !ts.isMetaProperty(p);
}
function nameOf(name) {
    if (name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name)
        || ts.isNumericLiteral(name)))
        return name.text;
}
function inferredName(node) {
    const p = node.parent;
    if (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p))
        return nameOf(p.name);
    if (ts.isJsxExpression(p) && ts.isJsxAttribute(p.parent))
        return `${p.parent.name.getText()} handler`;
}
export function scriptDecorators(node) {
    if (!ts.canHaveDecorators(node))
        return [];
    return (ts.getDecorators(node) ?? []).flatMap(d => {
        const expr = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
        if (ts.isIdentifier(expr))
            return [expr.text];
        if (!ts.isPropertyAccessExpression(expr))
            return [];
        const name = expr.getText();
        return /^[\p{L}_$][\p{L}\p{N}_$.]*$/u.test(name) ? [name] : [];
    });
}
export function scriptSymbols(b, program, source) {
    const checker = program.getTypeChecker();
    const ids = new Map();
    // TypeScript uses the same declaration node for both sides of a parameter property.
    const parameterFields = new Map();
    const uses = [];
    const heritage = [];
    function declare(node, scopeId, kind, name, options = {}) {
        const decorators = kind === "field" && ts.isParameter(node) ? undefined : scriptDecorators(node);
        const id = b.declare({ ...source(node), kind, name, scopeId, decorators, ...options });
        ids.set(node, id);
        return id;
    }
    function bind(node, scopeId, kind, initialized) {
        if (!ts.isIdentifier(node.name)) {
            return node.name.elements.flatMap(e => ts.isBindingElement(e) ? bind(e, scopeId, kind, initialized) : []);
        }
        const type = "type" in node ? node.type?.getText() : undefined;
        const id = declare(node, scopeId, kind, node.name.text, { type });
        if (initialized)
            uses.push({ node: node.name, scopeId, initialization: id });
        return [id];
    }
    function visit(node, ctx) {
        const { scopeId } = ctx;
        const parent = node.parent;
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause;
            if (clause?.name)
                declare(clause, scopeId, "import", clause.name.text);
            const bindings = clause?.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings))
                declare(bindings, scopeId, "import", bindings.name.text);
            else if (bindings)
                for (const spec of bindings.elements)
                    declare(spec, scopeId, "import", spec.name.text);
            return;
        }
        if (ts.isImportEqualsDeclaration(node)) {
            declare(node, scopeId, "import", node.name.text);
            return;
        }
        if (ts.isExportDeclaration(node) || ts.isJsxClosingElement(node))
            return;
        if (ts.isModuleDeclaration(node)) {
            const kind = ts.isStringLiteral(node.name) ? "module" : "namespace";
            const name = node.name.text;
            const id = declare(node, scopeId, kind, name, { key: name });
            const moduleId = b.module(source(node).file, name, kind, ctx.moduleId);
            const scope = b.scope(id);
            ctx = { scopeId: scope, varScope: scope, local: false, moduleId };
        }
        else if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
            || ts.isEnumDeclaration(node)) {
            const kind = ts.isClassLike(node) ? "class" : ts.isInterfaceDeclaration(node) ? "interface"
                : ts.isEnumDeclaration(node) ? "enum" : "type";
            const name = node.name?.text ?? inferredName(node) ?? "default";
            const id = declare(node, scopeId, kind, name, { key: kind === "interface" ? name : undefined,
                type: ts.isTypeAliasDeclaration(node) ? node.type.getText() : undefined });
            if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) {
                for (const clause of node.heritageClauses ?? [])
                    for (const { expression } of clause.types)
                        heritage.push({ id, base: expression });
            }
            ctx = { ...ctx, scopeId: b.scope(id) };
        }
        else if (ts.isTypeParameterDeclaration(node)) {
            declare(node, scopeId, "type", node.name.text, { type: node.constraint?.getText() });
        }
        else if (ts.isTypeLiteralNode(node)) {
            if (!ts.isTypeAliasDeclaration(parent)) {
                const { file, start } = source(node);
                ctx = { ...ctx, scopeId: b.block(scopeId, file, start) };
            }
        }
        else if (ts.isExpressionWithTypeArguments(node)) {
            if (!ts.isPartOfTypeNode(node))
                visit(node.expression, ctx);
            return;
        }
        else if (ts.isTypeNode(node)) {
            return;
        }
        else if (ts.isFunctionLike(node)) {
            const template = ts.isExpressionStatement(parent) && ts.isSourceFile(parent.parent) && ejsFile.test(source(node).file);
            const kind = ts.isConstructorDeclaration(node) || ts.isConstructSignatureDeclaration(node) ? "constructor"
                : ts.isFunctionDeclaration(node) || template ? "function"
                    : ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? "lambda"
                        : ts.isAccessor(node) ? "property" : "method";
            const name = template ? "EJS scriptlets" : nameOf(node.name) ?? inferredName(node) ?? kind;
            const id = declare(node, scopeId, kind, name, { returnType: node.type?.getText(),
                role: "body" in node && node.body ? "definition" : "declaration" });
            const scope = b.scope(id);
            const params = node.parameters.flatMap(p => {
                if (ts.isParameterPropertyDeclaration(p, node)) {
                    parameterFields.set(p, declare(p, scopeId, "field", p.name.text, { type: p.type?.getText() }));
                }
                return bind(p, scope, "parameter", false);
            });
            b.parameters(id, params);
            ctx = { ...ctx, scopeId: scope, varScope: scope, local: true };
        }
        else if (ts.isVariableDeclaration(node)) {
            const list = ts.isVariableDeclarationList(parent) ? parent : undefined;
            const kind = ctx.local || !list ? "local" : list.flags & ts.NodeFlags.Const ? "constant" : "variable";
            const scope = list && !(list.flags & ts.NodeFlags.BlockScoped) ? ctx.varScope : scopeId;
            const loop = list && (ts.isForOfStatement(list.parent) || ts.isForInStatement(list.parent));
            bind(node, scope, kind, !!node.initializer || !!loop);
        }
        else if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isEnumMember(node)
            || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
            const name = nameOf(node.name);
            const kind = ts.isPropertyDeclaration(node) ? "field" : ts.isEnumMember(node) ? "enumMember" : "property";
            if (name && mode(node) === "read") {
                declare(node, scopeId, kind, name, { type: "type" in node ? node.type?.getText() : undefined });
            }
        }
        else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword
            && checker.getSymbolAtLocation(node.left)?.valueDeclaration === node) {
            // In plain JS, TypeScript can bind a field to its first assignment in the constructor.
            const owner = ts.findAncestor(node, ts.isClassLike);
            const id = owner && ids.get(owner);
            if (id)
                declare(node, b.scope(id), "field", node.left.name.text);
        }
        else if ((ts.isBlock(node) && !ts.isFunctionLike(parent) && !ts.isCatchClause(parent))
            || ts.isCatchClause(node) || ts.isCaseBlock(node) || ts.isForStatement(node) || ts.isForOfStatement(node)
            || ts.isForInStatement(node) || (ts.isObjectLiteralExpression(node) && mode(node) === "read")) {
            const { file, start } = source(node);
            const scope = b.block(scopeId, file, start);
            ctx = ts.isClassStaticBlockDeclaration(parent)
                ? { ...ctx, scopeId: scope, varScope: scope, local: true } : { ...ctx, scopeId: scope };
        }
        else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
            || ts.isIdentifier(node) && valueIdentifier(node)) {
            uses.push({ node, scopeId });
        }
        ts.forEachChild(node, child => visit(child, ctx));
    }
    for (const file of program.getSourceFiles()) {
        if (file.isDeclarationFile || (!scriptLanguage(file.fileName) && !ejsFile.test(file.fileName))
            || program.getSyntacticDiagnostics(file).length)
            continue;
        b.syntax(file.fileName);
        const scopeId = b.root(file.fileName);
        visit(file, { scopeId, varScope: scopeId, local: false });
    }
    // Resolve only after all files have contributed declarations. Never guess by
    // spelling: a property on an unknown receiver is not a same-named local.
    function resolve(node, access) {
        const key = ts.isElementAccessExpression(node) ? node.argumentExpression : node;
        if (key !== node && !ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key))
            return;
        let symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(key);
        if (!symbol)
            return;
        if (symbol.flags & ts.SymbolFlags.Alias) {
            const target = checker.getAliasedSymbol(symbol);
            if (!target.declarations?.some(ts.isSourceFile))
                symbol = target;
        }
        const declarations = symbol.declarations;
        if (!declarations?.length)
            return;
        // JS repeats the declaration on each assignment; only the first owns the field.
        if (symbol.valueDeclaration && ts.isBinaryExpression(symbol.valueDeclaration))
            return ids.get(symbol.valueDeclaration);
        if (declarations.length === 2 && declarations.every(ts.isAccessor) && access !== "both") {
            const target = declarations.find(access === "write" ? ts.isSetAccessorDeclaration : ts.isGetAccessorDeclaration);
            return target && ids.get(target);
        }
        if (declarations.length > 1 && ts.isCallExpression(node.parent) && node.parent.expression === node) {
            const target = checker.getResolvedSignature(node.parent)?.declaration;
            if (target && ids.has(target))
                return ids.get(target);
        }
        const targets = new Set(declarations.map(d => ts.isParameter(d) && symbol.flags & ts.SymbolFlags.Property
            ? parameterFields.get(d) : ids.get(d)));
        if (targets.size === 1)
            return targets.values().next().value;
    }
    for (const { id, base } of heritage) {
        let symbol = checker.getSymbolAtLocation(base);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol);
        const target = symbol?.declarations?.map(d => ids.get(d)).find(Boolean);
        if (target)
            b.inherit(id, { id: target });
    }
    for (const { node, scopeId, initialization } of uses) {
        const access = initialization ? "write" : mode(node);
        const call = ts.isCallExpression(node.parent) && node.parent.expression === node;
        b.access({ ...source(node), scopeId, mode: access, symbolId: initialization ?? resolve(node, access),
            call: call ? true : undefined });
    }
}
