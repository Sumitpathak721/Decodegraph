import ts from "typescript";
import { plainText } from "./plainText.js";
export function answered(check, answer) {
    return { kind: "check", question: check.question, answer,
        explanation: answer ? check.yes : check.no, ...(check.rule && { rule: check.rule }) };
}
export function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
        node = node.expression;
    }
    return node;
}
export function constant(checker, node) {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
        && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) {
        return unwrap(declaration.initializer);
    }
}
export function builtin(checker, expr, name) {
    if (expr.getText() !== name)
        return false;
    const root = ts.isPropertyAccessExpression(expr) ? expr.expression : expr;
    return !checker.getSymbolAtLocation(root)?.declarations?.length;
}
const whole = {
    question: "Is it a whole number?", yes: "There is no fractional part.",
    no: "The number must be whole.", rule: { op: "whole" },
};
function wholeMinimum(value) {
    return {
        question: value === 1 ? "Is it a positive whole number?" : `Is it a whole number of at least ${value}?`,
        yes: `It’s a whole number of ${value} or more.`, no: `Use a whole number of ${value} or more.`,
        rule: { op: "and", rules: [{ op: "whole" }, { op: "ge", value }] },
    };
}
function limit(op, value, available = false) {
    const rule = { op, value };
    if (op === "le" && available)
        return {
            question: "Is there enough available?",
            yes: `You asked for no more than the ${value} available.`,
            no: `You asked for more than the ${value} available.`, rule,
        };
    if (op === "le")
        return {
            question: `Is the number within the limit of ${value}?`,
            yes: `It’s ${value} or less.`, no: `The number is above the limit of ${value}.`, rule,
        };
    if (op === "ge")
        return {
            question: `Is the number at least ${value}?`,
            yes: `It’s ${value} or more.`, no: `It’s below ${value}.`, rule,
        };
    return { question: `Is the number ${value}?`, yes: `It’s exactly ${value}.`, no: `It’s not ${value}.`, rule };
}
// A number input defaults to a step of one. Fractional step bases and
// arbitrary increments cannot be expressed by NumericRule.
export function formChecks(label, required, min, max, anyStep = false) {
    const checks = [];
    if (required)
        checks.push({
            question: `Did you fill in “${label}”?`, yes: "You filled in the required field.",
            no: `Fill in “${label}” before continuing.`, rule: { op: "present" },
        });
    if (!anyStep && min !== 1)
        checks.push(whole);
    if (!anyStep && min === 1)
        checks.push(wholeMinimum(min));
    else if (min !== undefined)
        checks.push(limit("ge", min));
    if (max !== undefined)
        checks.push(limit("le", max));
    return checks;
}
function negated(node) {
    return ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken;
}
const simple = new Map([
    ["isLoggedIn", { question: "Are you signed in?", yes: "You’re signed in.", no: "You’re signed out." }],
    ["isSignedIn", { question: "Are you signed in?", yes: "You’re signed in.", no: "You’re signed out." }],
    ["isValid", { question: "Are the details valid?", yes: "The details are valid.", no: "Some details are invalid." }],
    ["isAvailable", { question: "Is it available?", yes: "It’s available.", no: "It’s unavailable." }],
]);
export function condition(checker, expression, isValue) {
    let test = unwrap(expression);
    let inverted = false;
    while (ts.isPrefixUnaryExpression(test) && negated(test)) {
        inverted = !inverted;
        test = unwrap(test.operand);
    }
    if (ts.isIdentifier(test)) {
        const check = simple.get(test.text);
        return check && { ...check, inverted };
    }
    if (ts.isCallExpression(test) && (builtin(checker, test.expression, "confirm")
        || builtin(checker, test.expression, "window.confirm"))) {
        const message = test.arguments[0];
        const text = message && ts.isStringLiteralLike(message) && plainText(message.text);
        if (text && test.arguments.length === 1)
            return { question: `Do you confirm “${text}”?`, yes: "You confirmed.", no: "You cancelled.", inverted };
    }
    function integer(expr) {
        return ts.isCallExpression(expr) && builtin(checker, expr.expression, "Number.isInteger")
            && expr.arguments.length === 1 && isValue(expr.arguments[0]);
    }
    if (integer(test))
        return { ...whole, inverted };
    if (!ts.isBinaryExpression(test))
        return;
    const op = test.operatorToken.getText();
    if (op === "||" || op === "&&") {
        // Recognize only the complete guard. Dropping an unfamiliar clause
        // would silently change which answer leads to each outcome.
        const fail = op === "||";
        const parts = [unwrap(test.right)];
        let left = unwrap(test.left);
        while (ts.isBinaryExpression(left) && left.operatorToken.getText() === op && parts.length < 3) {
            parts.push(unwrap(left.right));
            left = unwrap(left.left);
        }
        parts.push(left);
        const guards = new Set();
        let minimum;
        for (const part of parts) {
            if (fail ? ts.isPrefixUnaryExpression(part) && negated(part) && integer(unwrap(part.operand)) : integer(part)) {
                guards.add("whole");
            }
            else if (ts.isBinaryExpression(part)) {
                const operator = part.operatorToken.getText();
                if (ts.isTypeOfExpression(part.left) && isValue(part.left.expression)
                    && operator === (fail ? "!==" : "===") && ts.isStringLiteral(part.right) && part.right.text === "number") {
                    guards.add("type");
                }
                else if (isValue(part.left) && ts.isNumericLiteral(part.right)) {
                    const value = Number(part.right.text);
                    if (operator === (fail ? "<" : ">="))
                        minimum = Math.ceil(value);
                    else if (operator === (fail ? "<=" : ">"))
                        minimum = Math.floor(value) + 1;
                    if (minimum !== undefined)
                        guards.add("minimum");
                }
            }
        }
        if (guards.size === parts.length && guards.has("whole") && minimum !== undefined && Number.isSafeInteger(minimum)) {
            return { ...wholeMinimum(minimum), inverted: inverted !== fail };
        }
        return;
    }
    const reversed = isValue(test.right);
    if (!reversed && !isValue(test.left))
        return;
    const bound = unwrap(reversed ? test.left : test.right);
    const literal = ts.isIdentifier(bound) ? constant(checker, bound) : bound;
    if (!literal || !ts.isNumericLiteral(literal) || !Number.isFinite(Number(literal.text)))
        return;
    const value = Number(literal.text);
    const available = ts.isIdentifier(bound) && /^(available|remaining|inStock|stock)$/i.test(bound.text);
    const compare = reversed ? ({ "<": ">", ">": "<", "<=": ">=", ">=": "<=" }[op] ?? op) : op;
    if (compare === "<=" || compare === ">")
        return { ...limit("le", value, available), inverted: inverted !== (compare === ">") };
    if (compare === ">=" || compare === "<")
        return { ...limit("ge", value), inverted: inverted !== (compare === "<") };
    if (compare === "===" || compare === "!==")
        return { ...limit("eq", value), inverted: inverted !== (compare === "!==") };
}
