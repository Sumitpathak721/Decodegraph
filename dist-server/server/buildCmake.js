export const maxCommands = 1000;
// Only structural names can reach a diagram. Never show arbitrary arguments,
// URL/path fragments, environment references, command output or set() values.
const sensitive = /passw(?:or)?d|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|bearer|[A-Za-z0-9_+-]{32,}/i;
export function buildName(value) {
    return !!value && value.length <= 128 && !sensitive.test(value)
        && /^[\w][\w.+-]*(?:::[\w][\w.+-]*)*$/.test(value);
}
export function relativePath(value) {
    return !!value && value.length <= 512 && !sensitive.test(value)
        && /^[\w.][\w.+ /\\-]*$/.test(value);
}
// Sticky tokens start exactly at the cursor. Quoted and bracket arguments
// consume their own parentheses; a malformed argument stops this file only.
function* calls(file, text, diagnostics) {
    const opening = /([a-z_]\w*)\s*\(/iy;
    const bracket = /#?\[(=*)\[/y;
    const word = /(?:[^\s()#"\\]|\\[\s\S])+/y;
    const quoted = /"((?:[^"\\]|\\[\s\S])*)"/y;
    let pos = 0, previous = 0, line = 1;
    function take(re) {
        re.lastIndex = pos;
        const match = re.exec(text);
        if (match)
            pos = re.lastIndex;
        return match;
    }
    let current = "", start = 0, depth = 0, args = [];
    while (pos < text.length) {
        const ch = text[pos];
        if (/\s/.test(ch)) {
            pos++;
            continue;
        }
        const block = take(bracket);
        if (block) {
            const close = `]${block[1]}]`;
            const end = text.indexOf(close, pos);
            if (end < 0)
                break;
            if (depth && ch !== "#") {
                const raw = text.slice(pos, end);
                args.push(raw.includes("$") ? "" : raw); // bracket literals do not expand
            }
            pos = end + close.length;
        }
        else if (ch === "#") {
            const end = text.indexOf("\n", pos);
            pos = end < 0 ? text.length : end;
        }
        else if (!depth) {
            start = pos;
            const match = take(opening);
            if (!match)
                break;
            current = match[1].toLowerCase();
            depth = 1;
        }
        else if (ch === "(") {
            depth++;
            pos++;
        }
        else if (ch === ")") {
            pos++;
            if (--depth === 0) {
                line += text.slice(previous, start).split("\n").length - 1;
                previous = start;
                yield { name: current, args, source: { file, start, end: pos, line } };
                args = [];
            }
        }
        else {
            const token = take(quoted) ?? take(word);
            if (!token)
                break;
            const value = token[1] ?? token[0];
            if (depth === 1)
                args.push(value.includes("\\") ? "" : value);
        }
    }
    if (depth || pos < text.length) {
        line += text.slice(previous, depth ? start : pos).split("\n").length - 1;
        diagnostics.push(`${file}:${line}: Incomplete or unsupported CMake syntax; remaining commands skipped.`);
    }
}
const modifiers = /^(?:PUBLIC|PRIVATE|INTERFACE|LINK_PRIVATE|LINK_PUBLIC|LINK_INTERFACE_LIBRARIES|debug|optimized|general)$/;
const targets = new Set(["add_library", "add_executable", "add_custom_target", "acad_json_rpc"]);
const packages = new Set(["find_package", "neutron_use_prebuilt", "fetchcontent_declare",
    "fetchcontent_makeavailable", "fetchcontent_populate", "externalproject_add"]);
export function cmakeCommands(file, text, diagnostics) {
    const commands = [];
    const vars = new Map([["CMAKE_CURRENT_SOURCE_DIR", "."], ["CMAKE_CURRENT_LIST_DIR", "."]]);
    function expand(arg) {
        if (arg.length > 512)
            return "";
        const value = arg.replace(/\$\{(\w+)\}/g, (_, key) => vars.get(key) ?? "$");
        return value.length <= 512 && !value.includes("$") ? value : "";
    }
    let remaining = 2000, truncated = false;
    function names(args, valid = (name) => buildName(name) && !modifiers.test(name)) {
        const result = new Set();
        for (const arg of args) {
            for (const name of expand(arg).split(";")) {
                if (!valid(name) || result.has(name))
                    continue;
                if (result.size === remaining) {
                    truncated = true;
                    return [...result];
                }
                result.add(name);
            }
        }
        return [...result];
    }
    for (const { name, args, source } of calls(file, text, diagnostics)) {
        if (commands.length >= maxCommands || remaining <= 0) {
            truncated = true;
            break;
        }
        const command = { source, label: buildName(name) ? name : "CMake command" };
        commands.push(command);
        const first = expand(args[0] ?? "");
        let subject = "";
        if (name === "set" || name === "unset") {
            if (!buildName(first))
                continue;
            vars.delete(first);
            if (name === "unset" || args.length < 2 || args.length > 128 || args.includes("CACHE") || args.includes("PARENT_SCOPE"))
                continue;
            const values = args.slice(1).map(expand);
            const value = values.join(";");
            if (value.length <= 512 && values.every(v => v.split(";").every(n => buildName(n) || relativePath(n)))) {
                vars.set(first, value);
            }
            // Publish's included footer consumes these explicit target and sibling declarations.
            if (first === "MY_TARGET_NAME" && buildName(value)) {
                command.label = "set MY_TARGET_NAME";
                command.target = subject = value;
                command.targetDeclaration = "hint";
            }
            else if (first === "MY_DEPENDENCIES") {
                const owner = vars.get("MY_TARGET_NAME");
                if (!owner || !buildName(owner))
                    continue;
                command.label = "set MY_DEPENDENCIES";
                command.target = subject = owner;
                command.relation = { kind: "target", label: first, names: names(args.slice(1)) };
            }
        }
        else if (name === "project" && buildName(first)) {
            vars.set("PROJECT_NAME", first);
            subject = first;
        }
        else if (targets.has(name) || (name === "neutron_add_copy_files_target" && first === "TARGET")) {
            const target = name === "neutron_add_copy_files_target" ? expand(args[1] ?? "") : first;
            if (!buildName(target))
                continue;
            command.target = subject = target;
            command.targetDeclaration = "explicit";
            if (args[1] === "ALIAS" && (name === "add_library" || name === "add_executable")) {
                command.relation = { kind: "target", label: "alias", names: names(args.slice(2, 3)) };
            }
            else if (name === "add_library" || name === "add_executable") {
                command.sources = names(args.slice(1), relativePath);
            }
        }
        else if (name === "target_sources" && buildName(first)) {
            command.target = subject = first;
            command.sources = names(args.slice(1), value => !modifiers.test(value) && relativePath(value));
        }
        else if (name === "target_link_libraries" || name === "add_dependencies" || name === "add_adsk_dependencies_to_target") {
            const adsk = name === "add_adsk_dependencies_to_target";
            const owner = adsk && args[0] === "TARGET" ? expand(args[1] ?? "") : first;
            const start = adsk ? args.indexOf("DEPENDENCIES") + 1 : 1;
            if (!start || !buildName(owner))
                continue;
            command.target = subject = owner;
            command.relation = { kind: "target", label: name, names: names(args.slice(start)) };
        }
        else if (packages.has(name)) {
            const list = names(name === "fetchcontent_makeavailable" ? args : args.slice(0, 1));
            command.relation = { kind: "package", label: name, names: list };
            subject = list[0];
        }
        else if (name === "include" || name === "add_subdirectory" || name === "neutron_add_subdirectories") {
            // Only the Neutron wrapper takes multiple source directories. Native CMake's
            // trailing arguments are a binary directory and flags, not more children.
            const multiple = name === "neutron_add_subdirectories";
            if (!multiple && !relativePath(first))
                continue;
            const paths = multiple ? names(args, relativePath) : [first];
            if (!paths.length)
                continue;
            command.relation = { kind: name === "include" ? "include" : "subdirectory", label: name, names: paths };
            subject = paths.length === 1 ? paths[0].split("/").at(-1) : `${paths.length} directories`;
        }
        if (subject)
            command.label += ` · ${subject}`;
        remaining -= command.relation?.names.length ?? command.sources?.length ?? 0;
    }
    if (truncated)
        diagnostics.push(`${file}: Build diagram limit reached; some declarations omitted.`);
    return commands;
}
