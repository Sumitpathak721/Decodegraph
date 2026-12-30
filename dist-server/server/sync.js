import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join, resolve, win32 } from "node:path";
import ts from "typescript";
import { boundedInteger, isCallField } from "../shared.js";
import { isDecimal, programFor } from "./analyze.js";
import { patchCall } from "./callEdits.js";
import { otherLanguage } from "./polyglot.js";
function quote(node, value) {
    const delimiter = node.getText().charAt(0);
    if (ts.isJsxAttribute(node.parent)) {
        // Backslashes do not escape attribute delimiters in JSX.
        const text = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
            .replaceAll(delimiter, delimiter === '"' ? "&quot;" : "&#39;")
            .replaceAll("\r", "&#13;").replaceAll("\n", "&#10;");
        return delimiter + text + delimiter;
    }
    const json = JSON.stringify(value);
    if (delimiter === '"')
        return json;
    let text = json.slice(1, -1).replaceAll('\\"', '"').replaceAll(delimiter, "\\" + delimiter);
    if (delimiter === "`")
        text = text.replaceAll("${", "\\${");
    return delimiter + text + delimiter;
}
function replacement({ field, value }, source, strings) {
    const raw = source.slice(field.start, field.end);
    const literal = strings.get(field.start);
    if (field.kind === "string") {
        if (!literal || literal.end !== field.end || literal.text !== field.value)
            throw new Error("Stale string field");
        return quote(literal, value);
    }
    if (raw !== field.value)
        throw new Error("Stale field");
    switch (field.kind) {
        case "number": {
            // Every analyzer-issued number must round-trip through the same grammar.
            // Standalone callers can also supply existing non-decimal TS tokens.
            if (isDecimal(raw)) {
                if (isDecimal(value))
                    return value;
                break;
            }
            let invalid = false;
            const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, undefined, value, () => { invalid = true; });
            if (scanner.scan() === ts.SyntaxKind.NumericLiteral && !invalid && scanner.getTextPos() === value.length
                && Number.isFinite(Number(scanner.getTokenValue())))
                return value;
            break;
        }
        case "boolean":
            if (value === "true" || value === "false")
                return value;
            break;
        case "operator":
            if (field.options?.includes(value) && ["===", "!==", "<", ">", "<=", ">="].includes(value))
                return value;
            break;
        case "choice":
            if (field.options?.includes(value) && /^[a-zA-Z_$][\w$]*$/.test(value))
                return value;
            break;
    }
    throw new Error(`Invalid ${field.kind} edit`);
}
function apply(file, source, changes) {
    const strings = new Map();
    if (changes.some(({ field }) => field.kind === "string")) {
        function visit(node) {
            if (ts.isStringLiteralLike(node))
                strings.set(node.getStart(), node);
            else
                ts.forEachChild(node, visit);
        }
        visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    }
    // Stream original offsets in order. The only container allowed is one inversion.
    changes.sort(({ field: a }, { field: b }) => a.start - b.start || Number(b.kind === "invert") - Number(a.kind === "invert"));
    let result = "", cursor = 0, close = -1;
    for (const change of changes) {
        const { field: { start, end, kind, value } } = change;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) {
            throw new Error("Invalid field span");
        }
        if (close !== -1 && start >= close) {
            result += source.slice(cursor, close) + ")";
            cursor = close;
            close = -1;
        }
        if (start < cursor || (close !== -1 && (end > close || kind === "invert" || kind === "choice"))) {
            throw new Error("Overlapping edits");
        }
        result += source.slice(cursor, start);
        if (kind === "invert") {
            if (value !== "false" || change.value !== "true")
                throw new Error("Invalid condition inversion");
            result += "!(";
            cursor = start;
            close = end;
        }
        else {
            result += replacement(change, source, strings);
            cursor = end;
        }
    }
    if (close !== -1)
        return result + source.slice(cursor, close) + ")" + source.slice(close);
    return result + source.slice(cursor);
}
function checkSyntax(changed) {
    // The candidate snapshot reparses the other languages before commit.
    const scripts = new Map([...changed].filter(([file]) => !otherLanguage(file)));
    if (!scripts.size)
        return;
    const program = programFor(scripts);
    if (program.getSourceFiles().length !== scripts.size)
        throw new Error("Could not check syntax of all changed files");
    const [error] = program.getSyntacticDiagnostics();
    if (error)
        throw new Error(`Invalid syntax in ${error.file.fileName}: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
}
export function patch(files, fields, edits) {
    const byId = new Map(fields.map(field => [field.id, field]));
    if (byId.size !== fields.length)
        throw new Error("Ambiguous field IDs");
    const grouped = new Map();
    for (const { id, value } of edits) {
        const field = byId.get(id);
        if (!field || typeof value !== "string")
            throw new Error("Unknown, duplicate or invalid edit");
        byId.delete(id);
        if (otherLanguage(field.file) && (field.kind !== "number" || !boundedInteger(field.value) || !boundedInteger(value))) {
            throw new Error("Invalid integer edit");
        }
        if (isCallField(field)) {
            if (edits.length !== 1)
                throw new Error("Call edits must be synced separately");
            return patchCall(files, field, value);
        }
        if (field.value === value)
            continue;
        const changes = grouped.get(field.file) ?? [];
        changes.push({ field, value });
        grouped.set(field.file, changes);
    }
    const changed = new Map();
    for (const [file, changes] of grouped) {
        const source = files.get(file);
        if (source === undefined)
            throw new Error("Unknown source file");
        const next = apply(file, source, changes);
        if (source !== next)
            changed.set(file, next);
    }
    if (changed.size)
        checkSyntax(changed);
    return changed;
}
async function verify(path, expected) {
    if (await fs.realpath(path) !== path || !(await fs.lstat(path)).isFile())
        throw new Error("Unsafe sync path");
    const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || !(await handle.readFile()).equals(Buffer.from(expected))) {
            throw new Error("File changed on disk. Reload before syncing.");
        }
        return stat.mode & 0o777;
    }
    finally {
        await handle.close();
    }
}
export async function commit(root, before, changed) {
    if (!changed.size)
        return;
    if (!(await fs.lstat(resolve(root))).isDirectory())
        throw new Error("Unsafe project root");
    const base = await fs.realpath(root);
    const temps = new Set();
    const staged = [];
    async function stage(path, text, mode) {
        const temp = join(dirname(path), `.decodegraph-${randomUUID()}.tmp`);
        const handle = await fs.open(temp, "wx", 0o600);
        temps.add(temp);
        try {
            await handle.writeFile(text);
            await handle.chmod(mode);
        }
        finally {
            await handle.close();
        }
        return temp;
    }
    let applied = 0;
    try {
        for (const [file, next] of changed) {
            const old = before.get(file);
            if (old === undefined || win32.isAbsolute(file) || file.includes("\\")
                || file.split("/").some(part => !part || part === "." || part === ".."))
                throw new Error("Unsafe sync path");
            if (old === next)
                continue;
            const path = join(base, file);
            const mode = await verify(path, old);
            const temp = await stage(path, next, mode);
            const backup = await stage(path, old, mode);
            staged.push({ path, old, next, temp, backup, mode });
        }
        for (const { path, old, temp, mode } of staged) {
            if (await verify(path, old) !== mode)
                throw new Error("File permissions changed on disk");
            await fs.rename(temp, path);
            temps.delete(temp);
            applied++;
        }
    }
    catch (error) {
        const failures = [];
        for (const { path, next, backup } of staged.slice(0, applied).reverse()) {
            try {
                await verify(path, next);
                await fs.rename(backup, path);
            }
            catch (failure) {
                // Leave the backup for recovery rather than clobber a concurrent edit.
                failures.push(failure);
            }
            temps.delete(backup);
        }
        if (failures.length)
            throw new AggregateError([error, ...failures], "Sync failed; rollback incomplete. Check .decodegraph-*.tmp backups.");
        throw error;
    }
    finally {
        await Promise.all([...temps].map(temp => fs.unlink(temp)));
    }
}
