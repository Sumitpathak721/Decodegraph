import { answered } from "./experienceChecks.js";
import { children, definitions, otherLanguage } from "./grammar.js";
import { plainText } from "./plainText.js";
function compact(node) {
    return node?.text.replace(/\s/g, "") ?? "";
}
function statements(node) {
    if (!node)
        return [];
    if (node.type === "else_clause")
        return statements(children(node)[0]);
    return node.type === "compound_statement" ? children(node) : [node];
}
function call(node) {
    const expr = node?.type === "expression_statement" ? children(node)[0] : node;
    if (expr?.type !== "call_expression")
        return;
    return { name: compact(expr.childForFieldName("function")), args: children(expr.childForFieldName("arguments")) };
}
// Read only the visible literal, never translation keys, identifiers or formatted text.
function literal(node, depth = 0) {
    if (!node || depth > 3)
        return;
    if (node.type === "string_literal") {
        const text = /^"([^"\\]{1,180})"$/.exec(node.text)?.[1];
        return text && plainText(text);
    }
    const c = call(node);
    if (c?.name === "_LCLZ" && c.args.length === 2)
        return literal(c.args[1], depth + 1);
    if (c?.args.length === 1 && /^(?:tr|QObject::tr|QStringLiteral|QString::fromStdWString)$/.test(c.name)) {
        return literal(c.args[0], depth + 1);
    }
}
function connections(fn, body) {
    const bindings = [];
    const labels = new Map();
    for (const statement of body) {
        if (statement.type === "return_statement" || statement.type === "throw_statement")
            break;
        if (statement.type === "if_statement" && statement.childForFieldName("condition")?.childForFieldName("value")?.type !== "identifier")
            continue;
        const direct = statement.type === "if_statement" ? statements(statement.childForFieldName("consequence")) : [statement];
        if (direct.length !== 1)
            continue;
        const c = call(direct[0]);
        if (!c) {
            const assignment = statement.type === "declaration" ? statement.childForFieldName("declarator") : children(statement)[0];
            const value = assignment?.childForFieldName("value") ?? assignment?.childForFieldName("right");
            const widget = assignment?.childForFieldName("declarator") ?? assignment?.childForFieldName("left");
            const args = value?.childForFieldName("arguments");
            if (widget && args && value?.type === "new_expression" && value.childForFieldName("type")?.text === "QPushButton") {
                labels.set(widget.text.replace(/^\*\s*/, ""), literal(children(args)[0]));
            }
            continue;
        }
        const label = /^(\w+)->setText$/.exec(c.name);
        if (label && statement === direct[0])
            labels.set(label[1], literal(c.args[0]));
        if (!/^(?:QObject::)?connect$/.test(c.name) || c.args.length !== 4)
            continue;
        const [widget, event, receiver, target] = c.args.map(compact);
        const signal = /^&(?:QLineEdit::(textEdited|textChanged|editingFinished)|QPushButton::(clicked))$/.exec(event);
        const slot = /^&(\w+)::(\w+)$/.exec(target);
        if (!signal || receiver !== "this" || !slot || slot[1] !== fn.scope.containers.at(-1) || !/^\w+$/.test(widget))
            continue;
        bindings.push({ widget, signal: signal[1] ?? signal[2], slot: slot[2], label: labels.get(widget) });
    }
    return bindings;
}
function check(node, input) {
    const expression = compact(node);
    if (expression === `${input}.isEmpty()`)
        return {
            question: "Is the text empty?", yes: "There’s no text.", no: "There’s some text.",
        };
    const limit = /^(.+)\.(?:length|size)\(\)>([1-9]\d{0,5})$/.exec(expression);
    if (limit?.[1] === input) {
        const count = `${limit[2]} character${limit[2] === "1" ? "" : "s"}`;
        return { question: `Is the text longer than ${count}?`, yes: `It’s longer than ${count}.`, no: `It fits within ${count}.` };
    }
    const c = call(node);
    if (!c || !/(?:^|::|->|\.)(?:containsUnsupportedString|containsUnsupportedCharacters|hasInvalidCharacters)$/.test(c.name)
        || c.args.length !== 1)
        return;
    const conversion = call(c.args[0]);
    const value = conversion?.args.length === 1 && /^(?:\w+::)*[Tt]oI?String$/.test(conversion.name)
        ? conversion.args[0] : c.args[0];
    if ([input, `${input}.toStdString().c_str()`, `${input}.toStdWString()`].includes(compact(value)))
        return {
            question: "Does the text contain characters that aren’t allowed?",
            yes: "Some characters aren’t allowed.", no: "No unsupported characters were found.",
        };
}
// For `a || b`, b is only checked when a was false. Never add a path for
// a missing else or assume that clearing a hint means the change was saved.
function branches(condition, input, results, otherwise, initial = []) {
    const parts = condition.childForFieldName("operator")?.text === "||" ? children(condition) : [condition];
    if (results.length !== parts.length)
        return;
    const paths = [];
    const steps = [...initial];
    for (const [i, part] of parts.entries()) {
        const test = check(part, input);
        if (!test)
            return;
        paths.push({ steps: [...steps, answered(test, true)], status: "neutral", result: results[i] });
        steps.push(answered(test, false));
    }
    if (otherwise)
        paths.push({ steps, status: "neutral", result: otherwise });
    return paths;
}
function hint(body) {
    const calls = body.map(call);
    const c = calls.at(-1);
    const widget = c && /^(\w+)->setToolTip$/.exec(c.name)?.[1];
    if (!widget || c.args.length !== 1 || !calls.slice(0, -1).every(s => s?.name === `${widget}->setStyleSheet`))
        return;
    return { widget, value: c.args[0] };
}
function typing(fn, condition, yes, no) {
    const params = fn.node.childForFieldName("declarator")?.childForFieldName("parameters");
    const input = /^\((?:const)?QString&?(\w+)\)$/.exec(compact(params))?.[1];
    const tip = hint(yes);
    if (!input || !tip)
        return;
    const { widget, value } = tip;
    let messages;
    if (value.type === "conditional_expression") {
        if (condition.childForFieldName("operator")?.text !== "||"
            || compact(condition.childForFieldName("left")) !== compact(value.childForFieldName("condition")))
            return;
        messages = children(value).slice(1).map(n => literal(n));
    }
    else
        messages = [literal(value)];
    if (!messages.every((s) => !!s))
        return;
    const other = hint(no);
    const cleared = other?.widget === widget && other.value.text === '""';
    const paths = branches(condition, input, messages.map(m => `A hint says “${m}”`), cleared ? "The hint is cleared." : undefined);
    const subject = messages.map(m => /\benter (?:a |an |the )?(?:valid )?((?:[a-z]+ ){0,2}(?:name|title|address))\b/i
        .exec(m)?.[1].toLowerCase()).find(Boolean);
    if (paths)
        return { kind: "typing", widget, subject, paths, ...(!cleared && { partial: true }) };
}
function finishing(declaration, condition, yes, no) {
    const source = /^QString(\w+)=(\w+)->text\(\)\.left\(([1-9]\d{0,5})\);$/.exec(compact(declaration));
    if (!source || yes.length !== 2 || no.length > 2)
        return;
    const [, input, widget, limit] = source;
    const prior = /^(\w+)=(\w+)->toPlainText\(\)\.toStdWString\(\);$/.exec(compact(yes[0]));
    if (!prior || compact(yes[1]) !== `${widget}->setText(QString::fromStdWString(${prior[1]}));`
        || compact(no.at(-1)) !== `${widget}->setText(${input});`)
        return;
    if (no.length === 2) {
        const copy = /^(\w+)=(?:\w+::)*\w+\((\w+)\.toStdWString\(\)\);$/.exec(compact(no[0]));
        if (!copy || copy[1] !== prior[1] || copy[2] !== input)
            return;
    }
    const reset = "The box returns to the previously displayed text.";
    const paths = branches(condition, input, [reset, reset], "The box shows the text within the limit.", [{ kind: "operation", text: `Only the first ${limit} character${limit === "1" ? " is" : "s are"} used.` }]);
    if (paths)
        return { kind: "finish", widget, display: prior[2], paths, partial: true };
}
function menu(body) {
    const labels = new Map();
    const items = [];
    let name;
    for (const statement of body) {
        if (statement.descendantsOfType(["return_statement", "throw_statement", "assignment_expression"]).length)
            return;
        if (statement.type === "declaration") {
            const declaration = statement.childForFieldName("declarator");
            if (statement.childForFieldName("type")?.text === "QMenu" && declaration?.type === "identifier") {
                if (name)
                    return;
                name = declaration.text;
            }
            const label = literal(declaration?.childForFieldName("value") ?? undefined);
            if (label)
                labels.set(compact(declaration?.childForFieldName("declarator")), label);
        }
        if (!name)
            continue;
        const c = call(statement.type === "declaration"
            ? statement.childForFieldName("declarator")?.childForFieldName("value") ?? undefined : statement);
        if (c && /(?:\.|->)(?:clear|removeAction|setText|setVisible|setHidden)$/.test(c.name))
            return;
        if (c?.name === `${name}.addAction`) {
            const text = literal(c.args[0]) ?? labels.get(compact(c.args[0]));
            if (!text || items.length >= 8)
                return;
            items.push(`“${text}”`);
        }
        const guarded = statement.type === "if_statement" &&
            /^\(QPushButton\*\w+=qobject_cast<QPushButton\*>\(sender\(\)\)\)$/.test(compact(statement.childForFieldName("condition")));
        const show = guarded ? call(statements(statement.childForFieldName("consequence")).at(-1)) : c;
        if (items.length && show?.name === `${name}.exec`) {
            return { kind: "menu", paths: [{ steps: [], status: "neutral", result: `The menu offers ${items.join(", ")}.` }], partial: true };
        }
    }
}
function handler(fn, body) {
    if (fn.body.text.includes(".addAction"))
        return menu(body);
    const index = body[0]?.type === "declaration" ? 1 : 0;
    const branch = body[index];
    if (branch?.type !== "if_statement")
        return;
    const condition = branch.childForFieldName("condition")?.childForFieldName("value");
    if (!condition)
        return;
    const yes = statements(branch.childForFieldName("consequence")), no = statements(branch.childForFieldName("alternative"));
    if (index === 1)
        return finishing(body[0], condition, yes, no);
    const box = call(yes[0]);
    if (box && /^QMessageBox::(?:warning|information|critical)$/.test(box.name)) {
        const text = literal(box.args[2]);
        const input = /^(\w+->text\(\))\./.exec(compact(condition))?.[1];
        const paths = input && text && branches(condition, input, [`You see “${text}”`]);
        if (paths)
            return { kind: "dialog", paths, partial: true };
        return;
    }
    if (body.length === 1)
        return typing(fn, condition, yes, no);
}
export function desktopExperiences(files) {
    const items = [];
    // Only parse small candidate sets, releasing each C++ tree before the next.
    let remaining = 2 * 1024 * 1024;
    for (const file of [...files.keys()].sort()) {
        if (otherLanguage(file) !== "cpp")
            continue;
        const text = files.get(file);
        if (text.length > remaining || !text.includes("connect") || !/QLineEdit::|QPushButton::/.test(text)
            || !/setToolTip|QMessageBox::|\.addAction/.test(text))
            continue;
        remaining -= text.length;
        const panels = new Map();
        definitions(new Map([[file, text]]), [], fn => {
            if (!fn.scope.containers.length || fn.node.hasError)
                return;
            for (let n = fn.node.parent; n; n = n.parent)
                if (n.type.startsWith("preproc_"))
                    return;
            const key = JSON.stringify([fn.scope.module, fn.scope.containers]);
            const panel = panels.get(key) ?? { bindings: [], handlers: new Map(), displays: new Set() };
            panels.set(key, panel);
            const body = children(fn.body);
            if (fn.body.text.includes("connect"))
                panel.bindings.push(...connections(fn, body));
            if (fn.body.text.includes("toPlainText")) {
                for (const statement of body) {
                    const copy = /^(\w+)->setText\((\w+)->toPlainText\(\)\);$/.exec(compact(statement));
                    if (copy)
                        panel.displays.add(`${copy[1]}:${copy[2]}`);
                }
            }
            panel.handlers.set(fn.name, panel.handlers.has(fn.name) ? undefined : handler(fn, body));
        }, true);
        for (const { handlers, bindings, displays } of panels.values()) {
            // A field's visible name comes from its typing hint, regardless of connection order.
            const priority = (b) => b.signal === "clicked" ? 2 : b.signal === "editingFinished" ? 1 : 0;
            bindings.sort((a, b) => priority(a) - priority(b));
            const edits = new Map();
            for (const { widget, signal, slot, label } of bindings) {
                const h = handlers.get(slot);
                if (!h)
                    continue;
                const id = `desktop-${items.length}`;
                const edit = edits.get(widget);
                let title;
                if (signal === "clicked") {
                    if (h.kind !== "menu" && (h.kind !== "dialog" || !label))
                        continue;
                    title = label ? `Click “${label}”` : "Click the menu button";
                }
                else if (h.kind === "typing" && h.widget === widget && signal.startsWith("text")) {
                    const paths = edit?.paths ?? new Set();
                    for (const path of h.paths)
                        paths.add(path);
                    edits.set(widget, { subject: h.subject ?? edit?.subject, paths });
                    title = `Edit the ${h.subject ?? "text"}`;
                }
                else if (h.kind === "finish" && h.widget === widget && signal === "editingFinished"
                    && edit?.subject && displays.has(`${widget}:${h.display}`)) {
                    title = `Finish editing the ${edit.subject}`;
                    for (const path of edit.paths)
                        (path.next ??= []).push(id);
                }
                else
                    continue;
                items.push({ id, title, action: `You ${title[0].toLowerCase()}${title.slice(1)}.`,
                    paths: h.paths, ...(h.partial && { partial: true }) });
                if (items.length >= 64)
                    return items;
            }
        }
    }
    return items;
}
