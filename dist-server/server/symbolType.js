// Split only at depth zero: Map<K, List<V>> and vector<T*> must keep
// their inner delimiters. Unknown syntax stays in sourceText.
function split(text, separator) {
    const stack = [], parts = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const open = "<([{".indexOf(ch);
        if (ch === ">" && text[i - 1] === "=")
            continue;
        if (open >= 0)
            stack.push(">)]}"[open]);
        else if (">)]}".includes(ch)) {
            if (stack.pop() !== ch)
                return [];
        }
        else if (!stack.length && text.startsWith(separator, i)) {
            parts.push(text.slice(start, i).trim());
            start = i + separator.length;
        }
    }
    parts.push(text.slice(start).trim());
    return stack.length || parts.includes("") ? [] : parts;
}
export function typeInfo(text, language) {
    const raw = text.trim();
    if (raw.length > 256)
        return { sourceText: raw.slice(0, 256), normalized: "other", truncated: true };
    function parse(value, depth = 0) {
        const sourceText = value.trim();
        const other = { sourceText, normalized: "other" };
        if (!sourceText || /["'`]/.test(sourceText))
            return other;
        if (depth >= 12)
            return { ...other, truncated: true };
        const child = (s) => parse(s, depth + 1);
        const wrap = (normalized, inner) => ({ sourceText, normalized, arguments: [child(inner)] });
        if (language === "typescript") {
            if (sourceText.startsWith("(") && split(sourceText, "=>").length > 1) {
                return { sourceText, normalized: "function" };
            }
            if (sourceText.startsWith("(") && sourceText.endsWith(")") && split(sourceText.slice(1, -1), ",").length === 1) {
                return { ...child(sourceText.slice(1, -1)), sourceText };
            }
        }
        if (["typescript", "python", "php", "java"].includes(language)) {
            for (const op of ["|", "&"]) {
                const parts = split(sourceText, op);
                if (parts.length > 1)
                    return { sourceText, normalized: op === "|" ? "union" : "intersection", arguments: parts.map(child) };
            }
        }
        if (language === "go") {
            if (sourceText.startsWith("*"))
                return wrap("pointer", sourceText.slice(1));
            const array = /^\[(\d*)\](.+)$/s.exec(sourceText);
            if (array) {
                const extent = Number(array[1]);
                if (!array[1])
                    return wrap("slice", array[2]);
                return { ...wrap("array", array[2]), ...(Number.isSafeInteger(extent) && { extent }) };
            }
            const map = /^map\[([\w.]+)\](.+)$/s.exec(sourceText);
            if (map)
                return { sourceText, normalized: "map", arguments: [child(map[1]), child(map[2])] };
        }
        if (language === "csharp" && sourceText.endsWith("?"))
            return wrap("nullable", sourceText.slice(0, -1));
        if (language === "php" && sourceText.startsWith("?"))
            return wrap("nullable", sourceText.slice(1));
        if (language === "typescript" && /^readonly\s/.test(sourceText)) {
            return { ...child(sourceText.slice(8)), sourceText, qualifiers: ["readonly"] };
        }
        if (language === "typescript" && sourceText.startsWith("[") && sourceText.endsWith("]")) {
            const parts = split(sourceText.slice(1, -1), ",");
            if (parts.length || sourceText === "[]")
                return { sourceText, normalized: "tuple", arguments: parts.map(child) };
        }
        if (language === "cpp") {
            const indirect = /^(.+?)\s*\(\s*(\*|&&?)\s*((?:(?:const|volatile|restrict)\s*)*)\)\s*(\([^()]*\)|(?:\[\d*\]\s*)+)$/s.exec(sourceText);
            if (indirect) {
                const [, base, op, qualifiers, suffix] = indirect;
                const inner = `${base} ${suffix}`;
                const target = suffix.startsWith("(") ? { sourceText: inner, normalized: "function" } : child(inner);
                return { sourceText, normalized: op === "*" ? "pointer" : "reference", arguments: [target],
                    ...(qualifiers && { qualifiers: qualifiers.trim().split(/\s+/) }),
                    ...(op !== "*" && { referenceKind: op === "&" ? "lvalue" : "rvalue" }) };
            }
            const ref = /(&&?)$/.exec(sourceText);
            if (ref)
                return { ...wrap("reference", sourceText.slice(0, ref.index)), referenceKind: ref[1] === "&" ? "lvalue" : "rvalue" };
            const ptr = /\*((?:\s*(?:const|volatile|restrict)\b)*)$/.exec(sourceText);
            if (ptr) {
                const qualifiers = ptr[1].trim();
                return { ...wrap("pointer", sourceText.slice(0, ptr.index)), ...(qualifiers && { qualifiers: qualifiers.split(/\s+/) }) };
            }
        }
        const array = /^(.+?)\s*\[(\d*)\]((?:\s*\[\d*\])*)$/s.exec(sourceText);
        if (array && language !== "python" && language !== "go" && (!array[2] || language === "cpp")) {
            const extent = Number(array[2]);
            return { ...wrap("array", array[1] + array[3]), ...(array[2] && Number.isSafeInteger(extent) && { extent }) };
        }
        const base = sourceText.replace(/^(?:(?:const|volatile|readonly|final)\s+)+/, "");
        if (base !== sourceText) {
            return { ...child(base), sourceText, qualifiers: sourceText.slice(0, -base.length).trim().split(/\s+/) };
        }
        const generic = (language === "python" || language === "go"
            ? /^([\w.]+)\s*\[(.+)\]$/s : /^([\w.:]+)\s*<(.+)>$/s).exec(base);
        if (generic) {
            const parts = split(generic[2], ",");
            if (parts.length)
                return { sourceText, normalized: "generic", name: generic[1], arguments: parts.map(child) };
        }
        const normalized = /^(?:(?:unsigned|signed)\s+)?(?:short|int|long(?: long)?|float|double|number|decimal|u?int(?:8|16|32|64)|float(?:32|64))$/i.test(base)
            ? "number" : /^(?:boolean|bool)$/i.test(base) ? "boolean"
            : /^(?:str|(?:std::)?string)$/i.test(base) ? "string"
                : /^(?:void|None|undefined)$/i.test(base) ? "void" : "other";
        return { sourceText, normalized };
    }
    return parse(raw);
}
