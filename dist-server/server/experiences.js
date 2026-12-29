import ts from "typescript";
import { answered, builtin, condition, constant, formChecks, unwrap } from "./experienceChecks.js";
import { plainText } from "./plainText.js";
function attr(tag, name) {
    const prop = tag.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText() === name);
    if (!prop || !ts.isJsxAttribute(prop))
        return;
    const value = prop.initializer;
    if (!value)
        return "true";
    const expr = ts.isJsxExpression(value) ? value.expression : value;
    if (expr && (ts.isStringLiteralLike(expr) || ts.isNumericLiteral(expr)))
        return expr.text;
    return expr?.kind === ts.SyntaxKind.TrueKeyword ? "true" : expr?.kind === ts.SyntaxKind.FalseKeyword ? "false" : null;
}
function hidden(tag) {
    return ["hidden", "disabled", "aria-hidden", "aria-disabled"].some(name => {
        const value = attr(tag, name);
        return value !== undefined && value !== "false";
    })
        || attr(tag, "type") === "hidden";
}
function visibleText(tag) {
    if (hidden(tag))
        return;
    const parts = [];
    if (ts.isJsxOpeningElement(tag)) {
        for (const child of tag.parent.children) {
            if (ts.isJsxText(child))
                parts.push(child.text);
            else if (ts.isJsxElement(child))
                parts.push(visibleText(child.openingElement) ?? "");
            else if (ts.isJsxExpression(child) && child.expression && ts.isStringLiteralLike(child.expression)) {
                parts.push(child.expression.text);
            }
        }
    }
    const value = tag.tagName.getText() === "input" && /^(submit|button)$/.test(attr(tag, "type") ?? "") && attr(tag, "value");
    return plainText(parts.join(" ").replace(/\s+/g, " ").trim() || value || attr(tag, "aria-label") || attr(tag, "title") || "");
}
function descendants(root) {
    const tags = [];
    function visit(node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
            tags.push(node);
        if (!ts.isFunctionLike(node))
            ts.forEachChild(node, visit);
    }
    visit(root);
    return tags;
}
function labelFor(tag, tags) {
    const owner = ts.findAncestor(tag, n => ts.isJsxElement(n) && n.openingElement.tagName.getText() === "label");
    const id = attr(tag, "id");
    const label = owner && ts.isJsxElement(owner) ? owner.openingElement
        : id ? tags.find(t => t.tagName.getText() === "label" && attr(t, "htmlFor") === id) : undefined;
    return (label && visibleText(label)) || plainText(attr(tag, "aria-label") || attr(tag, "placeholder") || "");
}
function numberField(tag, label, submit) {
    if (!label || tag.tagName.getText() !== "input" || attr(tag, "type") !== "number" || hidden(tag)
        || tag.attributes.properties.some(ts.isJsxSpreadAttribute)
        || ["readOnly", "form", "value", "defaultValue"].some(key => attr(tag, key) !== undefined))
        return;
    if (!submit)
        return { label, checks: [] };
    const name = attr(tag, "name");
    if (!name)
        return;
    if (submit.skipValidation)
        return { label, name, checks: [] };
    const min = attr(tag, "min"), max = attr(tag, "max"), step = attr(tag, "step"), required = attr(tag, "required");
    if (required === null || [min, max].some(s => s !== undefined
        && (!s || !/^-?(?:\d+|\d*\.\d+)$/.test(s) || Math.abs(Number(s)) > Number.MAX_SAFE_INTEGER))
        || (min && max && Number(min) > Number(max))
        || (step !== undefined && step !== "any" && Number(step) !== 1)
        || (step !== "any" && min !== undefined && !Number.isInteger(Number(min))))
        return;
    return { label, name, checks: formChecks(label, required === "true", min === undefined ? undefined : Number(min), max === undefined ? undefined : Number(max), step === "any") };
}
function interaction(attrNode) {
    const tag = attrNode.parent.parent;
    const event = attrNode.name.getText();
    if (hidden(tag) || ts.findAncestor(tag.parent, n => ts.isJsxElement(n) && hidden(n.openingElement)))
        return;
    if (event === "onSubmit" && tag.tagName.getText() === "form") {
        const tags = descendants(tag.parent);
        const buttons = tags.filter(t => !hidden(t) && (t.tagName.getText() === "button"
            ? ["submit", undefined].includes(attr(t, "type") ?? undefined)
            : t.tagName.getText() === "input" && attr(t, "type") === "submit"));
        const inputs = tags.filter(t => /^(input|select|textarea)$/.test(t.tagName.getText()) && !buttons.includes(t));
        const button = buttons.length === 1 ? buttons[0] : undefined;
        const title = button && visibleText(button);
        const overrides = [attr(tag, "noValidate"), button && attr(button, "formNoValidate")];
        const known = !overrides.includes(null) && ![tag, button].some(t => t?.attributes.properties.some(ts.isJsxSpreadAttribute));
        const skipValidation = known && overrides.includes("true");
        const field = known && inputs.length === 1 && buttons.length <= 1
            ? numberField(inputs[0], labelFor(inputs[0], tags), { skipValidation }) : undefined;
        const uncertainValidation = !field && !skipValidation && inputs.some(input => {
            const type = attr(input, "type");
            return type === null || /^(email|url|number|date|time|datetime-local|month|week)$/i.test(type ?? "")
                || input.attributes.properties.some(ts.isJsxSpreadAttribute)
                || ["required", "pattern", "minLength", "maxLength"].some(name => attr(input, name) !== undefined);
        });
        return { title: title || "Submit form", action: title ? `Choose “${title}”.` : "Submit the form.", field, uncertainValidation };
    }
    if (event === "onClick") {
        const title = visibleText(tag);
        return { title: title || "Choose a button", action: title ? `Choose “${title}”.` : "Choose a button." };
    }
    if (event === "onChange" || event === "onInput") {
        const label = labelFor(tag, descendants(ts.isJsxOpeningElement(tag) ? tag.parent.parent : tag.parent));
        return { title: label ? `Change ${label}` : "Change a field",
            action: label ? `Change “${label}”.` : "Change a field.", field: numberField(tag, label) };
    }
}
function refersTo(checker, expr, parameter) {
    return !!parameter && ts.isIdentifier(expr) && checker.getSymbolAtLocation(expr)?.valueDeclaration === parameter;
}
// Only carry a number across a verified chain of immutable bindings.
function boundNumber(checker, field, ctx, node, depth = 0) {
    const expr = unwrap(node);
    if (ts.isIdentifier(expr)) {
        if (refersTo(checker, expr, ctx.argument))
            return true;
        const init = constant(checker, expr);
        return !!init && depth < 8 && boundNumber(checker, field, ctx, init, depth + 1);
    }
    if (ctx.request && ts.isPropertyAccessExpression(expr) && expr.name.text === ctx.key) {
        const body = expr.expression;
        return ts.isPropertyAccessExpression(body) && body.name.text === "body" && refersTo(checker, body.expression, ctx.request);
    }
    function target(value) {
        return ts.isPropertyAccessExpression(value) && ["currentTarget", "target"].includes(value.name.text)
            && refersTo(checker, value.expression, ctx.event);
    }
    if (!field.name && ts.isPropertyAccessExpression(expr) && expr.name.text === "valueAsNumber")
        return target(expr.expression);
    if (!ts.isCallExpression(expr) || !builtin(checker, expr.expression, "Number") || expr.arguments.length !== 1)
        return false;
    const arg = expr.arguments[0];
    if (!field.name)
        return ts.isPropertyAccessExpression(arg) && arg.name.text === "value" && target(arg.expression);
    if (!ts.isCallExpression(arg) || !ts.isPropertyAccessExpression(arg.expression) || arg.expression.name.text !== "get"
        || arg.arguments.length !== 1 || !ts.isStringLiteralLike(arg.arguments[0]) || arg.arguments[0].text !== field.name)
        return false;
    let form = arg.expression.expression;
    if (ts.isIdentifier(form))
        form = constant(checker, form) ?? form;
    return ts.isNewExpression(form) && builtin(checker, form.expression, "FormData")
        && form.arguments?.length === 1 && target(form.arguments[0]);
}
function payload(checker, call, isValue) {
    const options = call.arguments[1];
    if (call.arguments.length > 2 || !call.arguments[0] || !ts.isStringLiteralLike(call.arguments[0]))
        return;
    if (!options)
        return {};
    if (!ts.isObjectLiteralExpression(options))
        return;
    // A single opens target can also come from an unrelated nested call.
    // Require static options so such a call cannot stand in for a route.
    let body;
    let headersSeen = false, json = false;
    for (const prop of options.properties) {
        if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name))
            return;
        const name = prop.name.getText().replace(/['"]/g, "");
        if (name === "body") {
            if (body)
                return;
            body = prop.initializer;
            continue;
        }
        if (name !== "headers") {
            if (!ts.isStringLiteralLike(prop.initializer))
                return;
            continue;
        }
        if (headersSeen || !ts.isObjectLiteralExpression(prop.initializer))
            return;
        headersSeen = true;
        for (const header of prop.initializer.properties) {
            if (!ts.isPropertyAssignment(header) || ts.isComputedPropertyName(header.name)
                || !ts.isStringLiteralLike(header.initializer))
                return;
            if (!ts.isStringLiteral(header.name) || header.name.text.toLowerCase() !== "content-type")
                continue;
            if (json || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(header.initializer.text.trim()))
                return;
            json = true;
        }
    }
    if (!body)
        return {};
    // JSON.stringify alone sends text, which the default Express JSON parser skips.
    if (!json || !ts.isCallExpression(body) || !builtin(checker, body.expression, "JSON.stringify") || body.arguments.length !== 1)
        return;
    const object = body.arguments[0];
    if (!ts.isObjectLiteralExpression(object) || object.properties.length !== 1)
        return;
    const prop = object.properties[0];
    if (ts.isShorthandPropertyAssignment(prop) && isValue(prop.name))
        return { key: prop.name.text };
    if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
        && isValue(prop.initializer))
        return { key: prop.name.text };
}
function reply(checker, call, response) {
    const method = call.expression, text = call.arguments[0];
    if (!ts.isPropertyAccessExpression(method) || method.name.text !== "send" || call.arguments.length !== 1
        || !ts.isStringLiteralLike(text))
        return;
    const result = plainText(text.text);
    if (!result)
        return;
    let owner = method.expression, code = 200;
    while (ts.isCallExpression(owner) && ts.isPropertyAccessExpression(owner.expression)) {
        const arg = owner.arguments[0];
        if (owner.arguments.length !== 1)
            return;
        if (owner.expression.name.text === "status" && ts.isNumericLiteral(arg))
            code = Number(arg.text);
        else if (owner.expression.name.text !== "type" || !ts.isStringLiteralLike(arg))
            return;
        owner = owner.expression.expression;
    }
    if (Number.isInteger(code) && code >= 200 && code < 600 && ![204, 205, 304].includes(code)
        && refersTo(checker, owner, response))
        return { result, status: code >= 400 ? "stopped" : code < 300 ? "success" : "neutral" };
}
function displayed(checker, call, state) {
    const method = call.expression.getText();
    if (call.arguments.length !== 1 || !/^(?:(?:window\.)?alert|toast(?:\.(?:success|error|info|warning))?)$/.test(method))
        return;
    if (method.endsWith("alert") && !builtin(checker, call.expression, method))
        return;
    const text = call.arguments[0];
    if (ts.isStringLiteralLike(text)) {
        const result = plainText(text.text);
        if (result)
            return { result, status: method === "toast.success" ? "success" : method === "toast.error" ? "stopped" : "neutral" };
    }
    if (!state.reply || !ts.isAwaitExpression(text) || !ts.isCallExpression(text.expression) || text.expression.arguments.length)
        return;
    const read = text.expression.expression;
    if (!ts.isPropertyAccessExpression(read) || read.name.text !== "text" || !ts.isIdentifier(read.expression))
        return;
    const init = constant(checker, read.expression);
    if (init && ts.isAwaitExpression(init) && init.expression === state.reply.request) {
        return { result: state.reply.result, status: state.reply.status };
    }
}
// Index original nodes by the exact ranges used by logicFlow. Labels are
// intentionally never parsed: they may be shortened or contain private data.
function sourceNodes(program) {
    const files = new Map();
    return (step) => {
        const { file, start, end } = step.source;
        if (!files.has(file)) {
            const source = program.getSourceFile(file);
            if (!source)
                return;
            const nodes = new Map();
            function visit(node) {
                if (!ts.isSourceFile(node))
                    nodes.set(`${node.getStart()}:${node.end}`, node);
                ts.forEachChild(node, visit);
            }
            visit(source);
            files.set(file, nodes);
        }
        return files.get(file)?.get(`${start}:${end}`);
    };
}
export function reactExperiences(program, events, logic) {
    if (!events.size)
        return [];
    const checker = program.getTypeChecker();
    const nodeFor = sourceNodes(program);
    const entries = new Map(logic.map(flow => [flow.id, flow.steps[0]]));
    const steps = new Map();
    const edges = new Map();
    for (const flow of logic) {
        for (const step of flow.steps)
            steps.set(step.id, step);
        for (const edge of flow.edges) {
            const outgoing = edges.get(edge.from) ?? [];
            outgoing.push(edge);
            edges.set(edge.from, outgoing);
        }
    }
    function target(step) {
        const entry = step.opens && entries.get(step.opens);
        const fn = entry && nodeFor(entry);
        if (entry && fn && ts.isFunctionLike(fn))
            return { entry, fn, params: fn.parameters };
    }
    const experiences = [];
    for (const [attribute, event] of events) {
        const action = interaction(attribute);
        if (!action)
            continue;
        const { field, title } = action;
        const paths = [];
        const experience = { id: `react:${event.id}`, title, action: action.action, paths };
        experiences.push(experience);
        let budget = 512, numeric = false;
        function unknown(state) {
            paths.push({ steps: state.steps, result: "What happens next is unclear.", status: "unknown" });
        }
        function finish(state) {
            if (!state.shown)
                return unknown(state);
            paths.push({ ...state.shown, steps: state.steps.slice(0, -1) });
        }
        function walk(step, state, ctx, done, depth) {
            if (paths.length >= 32 || --budget < 0 || depth > 96) {
                if (!experience.partial && paths.length < 32)
                    unknown(state);
                experience.partial = true;
                return;
            }
            if (!step || step.kind === "unknown")
                return unknown(state);
            const outgoing = edges.get(step.id) ?? [];
            function next(after) {
                if (!outgoing.length)
                    return done(after);
                if (outgoing.length !== 1)
                    return unknown(after);
                walk(steps.get(outgoing[0].to), after, ctx, done, depth + 1);
            }
            if (step.kind === "entry")
                return next(state);
            const node = nodeFor(step);
            if (!node || ts.isThrowStatement(node))
                return unknown(state);
            if (ts.isBlock(node) || (ts.isReturnStatement(node) && !node.expression))
                return next(state);
            const isValue = (value) => !!field && boundNumber(checker, field, ctx, value);
            if (step.kind === "decision" && ts.isExpression(node)) {
                const check = condition(checker, node, isValue);
                if (!check || step.restricted || outgoing.length !== 2
                    || !["Yes", "No"].every(label => outgoing.some(edge => edge.label === label)))
                    return unknown(state);
                if (check.rule)
                    numeric = true;
                // Identical form and application checks have the same answer. Do
                // not offer a response the user couldn't reach past validation.
                const known = check.rule && state.steps.find(s => s.kind === "check" && s.question === check.question
                    && JSON.stringify(s.rule) === JSON.stringify(check.rule));
                for (const edge of outgoing) {
                    const answer = (edge.label === "Yes") !== !!check.inverted;
                    if (known?.kind === "check" && answer !== known.answer)
                        continue;
                    const branch = known ? state.steps : [...state.steps, answered(check, answer)];
                    walk(steps.get(edge.to), { ...state, shown: undefined, steps: branch }, ctx, done, depth + 1);
                }
                return;
            }
            const expr = ts.isVariableStatement(node) && node.declarationList.declarations.length === 1
                ? node.declarationList.declarations[0].initializer
                : ts.isExpressionStatement(node) || ts.isReturnStatement(node) ? node.expression : ts.isExpression(node) ? node : undefined;
            if (!expr)
                return unknown(state);
            const value = unwrap(ts.isAwaitExpression(expr) ? expr.expression : expr);
            if (isValue(value) || ts.isLiteralExpression(value) || ts.isIdentifier(value)
                || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword)
                return next(state);
            if (ts.isNewExpression(value) && builtin(checker, value.expression, "FormData") && value.arguments?.length === 1
                && ts.isPropertyAccessExpression(value.arguments[0]) && refersTo(checker, value.arguments[0].expression, ctx.event))
                return next(state);
            if (!ts.isCallExpression(value))
                return unknown(state);
            const callee = value.expression;
            if (!value.arguments.length && ts.isPropertyAccessExpression(callee) && callee.name.text === "preventDefault"
                && refersTo(checker, callee.expression, ctx.event))
                return next(state);
            const child = target(step);
            if (child) {
                if (builtin(checker, callee, "fetch") || builtin(checker, callee, "window.fetch")) {
                    const body = payload(checker, value, isValue);
                    if (!body || ctx.fetch)
                        return unknown(state);
                    const route = { fetch: value, request: child.params[0], response: child.params[1], key: body.key };
                    const sent = { steps: [...state.steps, { kind: "operation", text: "Send your request." }] };
                    walk(child.entry, sent, route, next, depth + 1);
                    return;
                }
                if (checker.getResolvedSignature(value)?.declaration !== child.fn
                    || value.arguments.some(a => !ts.isLiteralExpression(a) && !ts.isIdentifier(a) && !isValue(a)))
                    return unknown(state);
                const argument = child.params[value.arguments.findIndex(isValue)];
                walk(child.entry, state, { argument, fetch: ctx.fetch }, next, depth + 1);
                return;
            }
            if (ctx.fetch) {
                if (!ctx.response || state.reply)
                    return unknown(state);
                const message = reply(checker, value, ctx.response);
                if (!message)
                    return unknown(state);
                return next({ ...state, reply: { ...message, request: ctx.fetch } });
            }
            const shown = displayed(checker, value, state);
            if (!shown)
                return unknown(state);
            next({ ...state, shown, steps: [...state.steps, { kind: "operation", text: `Show “${shown.result}”.` }] });
        }
        const initial = { steps: [] };
        for (const check of field?.checks ?? []) {
            paths.push({ steps: [...initial.steps, answered(check, false)], result: "The form isn’t sent.", status: "stopped" });
            initial.steps.push(answered(check, true));
        }
        const handler = target(event);
        if (handler && !action.uncertainValidation)
            walk(handler.entry, initial, { event: handler.params[0] }, finish, 0);
        else
            unknown(initial);
        if (field && numeric && !experience.partial && paths.every(path => path.status !== "unknown"
            && path.steps.every(step => step.kind !== "check" || step.rule)))
            experience.input = { label: field.label };
    }
    return experiences;
}
