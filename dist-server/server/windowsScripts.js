import { emptyParsed } from "../shared.js";
export function windowsFile(file) {
    return /\.(?:cmd|bat|ps1|psm1)$/i.test(file);
}
// Keep original UTF-16 offsets, but replace quoted/escaped data with opaque
// operands before recognizing any syntax. Never evaluate an expansion.
function scan(file, input, ps, report) {
    const root = [];
    const stack = [root];
    let line = 1, start = 0, firstLine = 1, count = 0, parens = 0;
    let text = "", quote = "", here = "", comments = 0;
    const fail = (message) => report(line, `${message}; skipped script.`);
    function flush(end) {
        const value = (ps ? text : text.replace(/^@\s*/, "")).trim();
        text = "";
        if (!value)
            return;
        const part = { text: value, source: { file, start, end, line: firstLine } };
        stack.at(-1).push(part);
        count++;
        return part;
    }
    if (input.length > 512 * 1024)
        return fail("Size limit exceeded");
    for (let i = 0; i < input.length; i++) {
        const c = input[i], next = input[i + 1];
        if (count >= 4096 || text.length > 8192 || stack.length > 64 || parens > 64 || comments > 64) {
            return fail("Statement or nesting limit exceeded");
        }
        if (c === "\n" || c === "\r") {
            if (!ps && quote)
                return fail("Unterminated quote");
            if (!quote && !here && !comments) {
                if (parens)
                    text += " ";
                else
                    flush(i);
            }
            if (c === "\r" && next === "\n")
                i++;
            line++;
            continue;
        }
        if (comments) {
            if (c === "<" && next === "#") {
                comments++;
                i++;
            }
            else if (c === "#" && next === ">") {
                comments--;
                i++;
            }
            continue;
        }
        if (here) {
            if (c === here && next === "@" && /[\r\n]/.test(input[i - 1])) {
                here = "";
                i++;
            }
            continue;
        }
        if (!text && !quote) {
            if (/\s/.test(c))
                continue;
            start = i;
            firstLine = line;
        }
        if (ps ? quote !== "'" && c === "`" : !quote && c === "^") {
            if (next === "\r" || next === "\n") {
                i += next === "\r" && input[i + 2] === "\n" ? 2 : 1;
                line++;
            }
            else {
                if (!quote)
                    text += "?";
                i++;
            }
            continue;
        }
        if (quote) {
            if (c === quote) {
                if (ps && next === quote)
                    i++;
                else
                    quote = "";
            }
            continue;
        }
        if (ps && c === "<" && next === "#") {
            comments++;
            if (text)
                text += " ";
            i++;
            continue;
        }
        if (ps ? c === "#" : !text && /^@?(?:::|rem(?:\s|$))/i.test(input.slice(i, i + 5))) {
            while (i + 1 < input.length && !/[\r\n]/.test(input[i + 1]))
                i++;
            continue;
        }
        if (ps && c === "@" && (next === "'" || next === '"')) {
            here = next;
            text += "?";
            i++;
        }
        else if (c === '"' || ps && c === "'") {
            // The call operator accepts a quoted literal command name. Only
            // retain a plain identifier in that position, never its arguments.
            const literal = ps && /^&\s*$/.test(text) && /^(["'])([a-z_][\w-]{0,127})\1/i.exec(input.slice(i, i + 130));
            if (literal) {
                text += literal[2];
                i += literal[0].length - 1;
                continue;
            }
            quote = c;
            text += "?";
        }
        else if (ps && (c === "(" || c === ")")) {
            parens += c === "(" ? 1 : -1;
            if (parens < 0)
                return fail("Unexpected parenthesis");
            text += c;
        }
        else if (parens) {
            text += c;
        }
        else if (ps ? c === "{" : c === "(" && !/^@?echo\b/i.test(text)) {
            const list = stack.at(-1);
            let header = flush(i);
            const last = list.at(-1);
            if (!header && ps && last && !last.body && /^(?:function|if|elseif|else|filter)\b/i.test(last.text)) {
                header = last;
            }
            if (!header) {
                text = ps ? "{" : "(";
                header = flush(i + 1);
            }
            header.body = [];
            stack.push(header.body);
        }
        else if (!ps && c === ")" && stack.length === 1 && /^@?echo\b/i.test(text)) {
            text += c;
        }
        else if (ps ? c === "}" : c === ")") {
            flush(i);
            if (stack.length === 1)
                return fail("Unexpected closing block");
            stack.pop();
            stack.at(-1).at(-1).source.end = i + 1;
        }
        else if ((c === "&" || c === "|") && next === c) {
            // Don't invent an unconditional second command for short-circuit chains.
            text += c + c;
            i++;
        }
        else if (ps ? c === ";" || c === "|" : c === "&" && input[i - 1] !== ">") {
            flush(i);
        }
        else
            text += c;
    }
    if (stack.length !== 1 || quote || here || comments || parens)
        return fail("Unterminated block, comment or string");
    flush(input.length);
    return root;
}
// Only accept a complete, known CMD condition before treating its tail as
// executable. In particular, a 'goto' inside an echo argument isn't a jump.
const cmdIf = /^if\s+(?:\/i\s+)?(?:not\s+)?(?:(?:exist|defined|errorlevel|cmdextversion)\s+\S+|\S+?\s*==\s*\S+|\S+\s+(?:equ|neq|lss|leq|gtr|geq)\s+\S+)(?:\s+(.+))?$/i;
const functionName = /^(?:function|filter)\s+([a-z_][\w-]*)(?:\s*\(.*\))?$/i;
const labelName = /^:([\w.-]+)$/;
const sensitive = /password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|[\w-]{32}/i;
function parseFile(file, input, result, emit) {
    const ps = /\.psm?1$/i.test(file);
    const scope = { language: ps ? "powershell" : "cmd", module: file, containers: [], wrappers: [] };
    const report = (line, message) => result.diagnostics.push(`${file}:${line}: ${message}`);
    const parts = scan(file, input, ps, report);
    if (!parts?.length)
        return;
    const units = [];
    const symbols = new Map();
    function define(source, name, body = []) {
        const id = `windows:${file}:${units.length}`;
        const label = !name ? file : sensitive.test(name) ? (ps ? "Function" : "Label") : ps ? name : `:${name}`;
        const owner = { id, kind: name ? "action" : "entry", label, scope, source, fields: [], opens: `logic:${id}` };
        result.steps.push(owner);
        units.push({ owner, body });
        if (!name)
            result.entries.push(owner);
        else {
            const key = name.toLowerCase();
            if (symbols.has(key))
                report(source.line, "Ambiguous duplicate definition.");
            symbols.set(key, symbols.has(key) ? null : owner);
        }
        return body;
    }
    let current = define({ file, start: 0, line: 1, end: input.length });
    for (const part of parts) {
        const name = (ps ? functionName : labelName).exec(part.text)?.[1];
        if (ps && name && part.body)
            define(part.source, name, part.body);
        else if (!ps && name && !part.body)
            current = define(part.source, name);
        else
            current.push(part);
    }
    for (const [index, { owner, body }] of units.entries()) {
        const name = index === 0 ? file : `${owner.label} · ${file}`;
        const flow = { id: owner.opens, kind: "logic", name, scope, steps: [], edges: [] };
        result.logic.push(flow);
        function step(source, incoming, kind, label, target) {
            const id = `${flow.id}:${flow.steps.length}`;
            const node = { id, source, scope, kind, label, fields: [] };
            flow.steps.push(node);
            for (const edge of incoming)
                flow.edges.push({ ...edge, id: `${flow.id}:e${flow.edges.length}`, to: id });
            if (target) {
                node.opens = target.opens;
                result.links.push({
                    id: `windows:link:${result.links.length}`, from: owner.id, to: target.id,
                    label: label === "Fall through" ? "falls through" : label === "Goto" ? "goto" : "calls",
                });
                if (kind !== "decision")
                    node.label += ` ${target.label}`;
            }
            return id;
        }
        function psCall(text, source) {
            const expr = text.replace(/^\$[\w:]+\s*=(?!=)\s*/, "").replace(/^\((.*)\)$/, "$1").trim();
            const name = /^(?:&\s*)?([a-z_][\w-]*)(?=\s|$)/i.exec(expr)?.[1]?.toLowerCase();
            if ((!name && /^[&.]/.test(expr)) || name === "invoke-expression" || name === "iex" || expr.includes("$(")) {
                report(source.line, "Dynamic PowerShell invocation not resolved.");
                return null;
            }
            if (name === "read-host" && !symbols.has(name))
                emit?.({ group: "Console", title: "Enter text", source });
            return name ? symbols.get(name) : undefined;
        }
        function command({ text, source, body }, incoming) {
            function unknown(message, terminal = false) {
                report(source.line, message);
                const from = step(source, incoming, "unknown", "Unresolved command");
                return terminal ? [] : [{ from }];
            }
            if (!ps && body && text === "(")
                return walk(body, incoming);
            if (ps && /^(?:function|filter)\b/i.test(text))
                return unknown("Nested or unsupported function definition.");
            if (body || /&&|\|\|/.test(text) || (!ps && /\||^:|^(?:for|if)\s/i.test(text))) {
                return unknown("Unsupported block or conditional command; control flow not expanded.");
            }
            const terminal = (ps ? /^(return|exit|throw)(?=\s|\(|$)/i : /^(exit)(?=\s|$)/i).exec(text)?.[1];
            if (terminal) {
                const call = ps && /^return$/i.test(terminal) ? psCall(text.slice(terminal.length).trim(), source) : undefined;
                step(source, incoming, "result", terminal.toLowerCase(), call ?? undefined);
                return [];
            }
            if (ps) {
                const target = psCall(text, source);
                return [{ from: step(source, incoming, target === null ? "unknown" : "action", target ? "Call" : "Command", target ?? undefined) }];
            }
            const transfer = /^(goto|call)(?:\s+|(?=:)|$)(\S*)/i.exec(text);
            if (transfer) {
                const jump = transfer[1].toLowerCase() === "goto", ref = transfer[2];
                if (jump && /^:eof$/i.test(ref)) {
                    step(source, incoming, "result", "Goto :EOF");
                    return [];
                }
                if (!(jump ? /^:?[\w.-]+$/ : labelName).test(ref))
                    return unknown("Dynamic or external CMD target not resolved.", jump);
                const target = symbols.get(ref.replace(/^:/, "").toLowerCase());
                if (!target)
                    return unknown("Unresolved or ambiguous CMD label.", jump);
                const from = step(source, incoming, jump ? "result" : "action", jump ? "Goto" : "Call", target);
                return jump ? [] : [{ from }];
            }
            if (/^[%!]/.test(text))
                return unknown("Dynamic CMD command not resolved.");
            if (emit && !text.includes("<")) {
                if (/^choice(?:\.exe)?(?!\s+\/\?)(?:\s|$)/i.test(text)) {
                    emit({ group: "Console", title: "Select an option", source });
                }
                else if (/^set\s+\/p\s+(?:\?|[^\s=]+=)/i.test(text)) {
                    emit({ group: "Console", title: "Enter text", source });
                }
            }
            return [{ from: step(source, incoming, "action", "Command") }];
        }
        function walk(list, live) {
            for (let i = 0; live.length && i < list.length; i++) {
                let part = list[i];
                if (!/^if(?:\s|\()/i.test(part.text)) {
                    live = command(part, live);
                    continue;
                }
                const joined = [];
                while (true) {
                    const { text, source, body } = part;
                    const condition = (ps ? /^(?:if|elseif)\s*\((.*)\)$/i : cmdIf).exec(text);
                    const target = ps && condition ? psCall(condition[1].trim(), source) : undefined;
                    const from = step(source, live, "decision", "If", target ?? undefined);
                    const yes = [{ from, label: "Yes" }];
                    if (condition && body && (ps || !condition[1]))
                        joined.push(...walk(body, yes));
                    else if (!ps && condition?.[1] && !body)
                        joined.push(...command({ text: condition[1], source }, yes));
                    else {
                        report(source.line, "Unsupported if statement; branch not expanded.");
                        joined.push(...yes);
                    }
                    live = [{ from, label: "No" }];
                    const next = list[i + 1];
                    if (!next || !body)
                        break;
                    if (ps && /^elseif(?:\s|\()/i.test(next.text)) {
                        part = list[++i];
                        continue;
                    }
                    if (/^else$/i.test(next.text) && next.body) {
                        live = walk(next.body, live);
                        i++;
                    }
                    else if (!ps && /^else\s/i.test(next.text)) {
                        live = command({ ...next, text: next.text.slice(4).trim() }, live);
                        i++;
                    }
                    break;
                }
                live = joined.concat(live);
            }
            return live;
        }
        const live = walk(body, [{ from: step(owner.source, [], "entry", owner.label) }]);
        const next = ps ? undefined : units[index + 1]?.owner;
        if (live.length)
            step(owner.source, live, "result", next ? "Fall through" : "End", next);
    }
}
export function parseWindows(files, emit) {
    const result = emptyParsed();
    for (const [file, input] of files)
        if (windowsFile(file))
            parseFile(file, input, result, emit);
    return result;
}
