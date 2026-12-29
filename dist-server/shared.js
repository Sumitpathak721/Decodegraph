export const languages = {
    python: "Python", java: "Java", cpp: "C++", typescript: "TypeScript", javascript: "JavaScript",
    csharp: "C#", dotnet: ".NET", ruby: "Ruby", php: "PHP", go: "Go", bash: "Shell",
    cmd: "CMD", powershell: "PowerShell", cmake: "CMake", html: "HTML", css: "CSS", xml: "XML",
};
export function isCallField(field) {
    return field.kind === "insertCall" || field.kind === "removeCall";
}
export function boundedInteger(value) {
    return /^(?:0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 2_147_483_647;
}
export const sensitiveName = /password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|bearer|-----BEGIN/i;
// Only identifier paths and boolean/null checks qualify. Never unmask
// quoted values, calls, comments, indexing or arbitrary expressions.
export function memberQuestion(raw) {
    if (raw.length > 240 || sensitiveName.test(raw))
        return;
    let text = raw.trim();
    while (/^\([\s\S]*\)$/.test(text))
        text = text.slice(1, -1).trim();
    text = text.replace(/^(!\s*|not\s+)\(([^()]*)\)$/, "$1$2").trim();
    const match = /^(!\s*|not\s+)?([a-zA-Z_]\w*(?:\s*(?:->|\.)\s*[a-zA-Z_]\w*)*)(?:\s*(===?|!==?|\bis not\b|\bis\b)\s*(true|false|True|False|nullptr|null|NULL|None|undefined))?$/.exec(text);
    if (!match)
        return;
    const [, negation, path, op, value] = match;
    if (negation && op)
        return;
    const parts = path.split(/\s*(?:->|\.)\s*/);
    if (parts.some(name => name.length >= 32 && (/\d{6}|[a-f0-9]{24}/i.test(name)
        || (name.match(/[a-z]{3,}/g)?.length ?? 0) < 2)))
        return;
    const field = parts.at(-1);
    if (parts.length === 1 && !/^(?:m_|m[A-Z]|_[A-Za-z])/.test(field))
        return;
    const words = field.replace(/^(?:m_|m(?=[A-Z])|_)/, "").replace(/^[bp](?=[A-Z])/, "")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/_+/g, " ").trim().toLowerCase().replace(/\bcmd\b/g, "command");
    if (!words || /\w{32}/.test(words))
        return;
    const negative = !!negation || op === "!=" || op === "!==" || op === "is not";
    if (value && (op === "!==" || op === "===" || op.startsWith("is"))) {
        return `Is the value of “${words}” ${negative ? "anything other than" : "exactly"} ${value}?`;
    }
    if (value && !/^(?:true|false)$/i.test(value)) {
        return `Is ${words} ${negative ? "present" : "missing"}?`;
    }
    const not = negative !== (value?.toLowerCase() === "false") ? "not " : "";
    const state = /^(is|are|has|have|can|should|will|was|were) (.+)$/.exec(words);
    if (state?.[1] === "is" && !state[2].includes(" "))
        return `Is it ${not}${state[2]}?`;
    if (state && !not)
        return `${state[1][0].toUpperCase()}${state[1].slice(1)} ${state[2]}?`;
    if (state)
        return `Is the “${words}” flag off?`;
    if (words.endsWith(" spawned"))
        return `Has the ${words.slice(0, -8)} ${not}been started?`;
    if (words.startsWith("show "))
        return `Should the app ${not}${words}?`;
    return `Is ${words} ${not}set?`;
}
export const semanticVersion = "1.2";
// Inspector navigation and server graph queries should resolve the same implementation.
export function sourceTarget(flows, site) {
    if (!("start" in site)) {
        // Configured sources identify a file, not an executable line. Prefer its
        // owning component, not a caller that happens to mention that file.
        let summary;
        for (const flow of flows) {
            if (!flow.id.startsWith("component:") && !flow.id.startsWith("class:") && flow.kind !== "logic")
                continue;
            for (const step of flow.steps.slice(0, flow.ownedCount)) {
                if (step.source.file === site.file)
                    return { flow, step, distance: 0 };
                if (!summary && step.members?.some(m => m.file === site.file))
                    summary = { flow, step, distance: 0 };
            }
        }
        return summary;
    }
    let enclosing;
    let sameLine;
    for (const flow of flows) {
        if (flow.kind !== "logic" && flow.kind !== "component")
            continue;
        for (const step of flow.steps) {
            const span = step.source;
            if (span.file !== site.file)
                continue;
            if (span.start <= site.start && span.end >= site.end) {
                const distance = span.end - span.start;
                if (!enclosing || distance < enclosing.distance || (distance === enclosing.distance && flow.kind === "logic")) {
                    enclosing = { flow, step, distance };
                }
            }
            else if (span.line === site.line) {
                const distance = Math.abs(span.start - site.start);
                if (!sameLine || distance < sameLine.distance)
                    sameLine = { flow, step, distance };
            }
        }
    }
    return enclosing ?? sameLine;
}
function mapNext(paths, resolve) {
    return paths.map(path => {
        if (!path.next)
            return path;
        const { next, ...rest } = path;
        const ids = [...new Set(next.map(resolve).filter(id => id !== undefined))];
        return ids.length ? { ...rest, next: ids } : rest;
    });
}
export function scopeExperiences(items, section) {
    const scope = (id) => `${section}:${id}`;
    return items.map(item => ({ ...item, id: scope(item.id), paths: mapNext(item.paths, scope) }));
}
export function uniqueExperiences(items, limit = items.length) {
    // First group by visible behavior. Split groups by their destinations until
    // stable, so matching cycles across scans don't depend on scan-local IDs.
    const unique = new Map();
    let aliases = new Map();
    let previousSize;
    do {
        previousSize = unique.size;
        unique.clear();
        const ids = new Map();
        for (const item of items) {
            const paths = mapNext(item.paths, id => aliases.get(id));
            const key = JSON.stringify([item.title, item.action, paths, item.input, item.partial, item.trace?.id]);
            const first = unique.get(key) ?? item;
            unique.set(key, first);
            ids.set(item.id, first.id);
        }
        aliases = ids;
    } while (unique.size > previousSize && unique.size < items.length);
    const kept = [...unique.values()].slice(0, Math.max(0, limit));
    const retained = new Set(kept.map(item => item.id));
    for (const [id, target] of aliases)
        if (!retained.has(target))
            aliases.delete(id);
    return kept.map(item => ({ ...item, paths: mapNext(item.paths, id => aliases.get(id)) }));
}
export function emptyParsed() {
    return { steps: [], links: [], entries: [], logic: [], fields: [], diagnostics: [] };
}
export function locationKey({ section, flowId, stepId }) {
    return JSON.stringify([section, flowId, stepId]);
}
// A reference to the screen takes precedence over a conversational pronoun.
export function questionScope(prompt) {
    if (/\b(?:here|on (?:the|my) canvas|(?:this|these|those)(?!\s+(?:project|repo|repository|codebase|app)\b))\b/i.test(prompt)
        || /\b(?:current(?:ly open)?|active|selected|visible|open|highlighted|my)\s+(?:flow(?:chart)?|workflow|canvas|diagram|node|step|method|function|class|component|action|path|selection|code|view|file|symbol|trace|branch|edge|check|call|line)s?\b/i.test(prompt)
        || /^(?:please\s+)?(?:explain|describe|summarize|walk me through)\s+(?:the\s+)?(?:flow(?:chart)?|workflow|diagram|selection|canvas)[?.! ]*$/i.test(prompt))
        return "active";
    if (/\b(?:it|they|them|previous answer|you mentioned)\b/i.test(prompt)
        || /^(?:please )?(?:what are |what is |show |explain |describe |list |show me )?(?:its|their)\b/i.test(prompt)
        || /^(?:what happens next|why|continue|tell me more|explain that)[?!. ]*$/i.test(prompt))
        return "followUp";
    return "search";
}
