import { SaxesParser } from "saxes";
import { emptyParsed, sensitiveName } from "../shared.js";
import { plainText } from "./plainText.js";
export const msbuildProject = /\.(?:cs|vcx|fs|vb)proj$/i;
const document = /\.(?:xml|xaml|plist)$/i;
const plistDoctype = /^\s+plist\s+PUBLIC\s+(["'])-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN\1\s+(["'])http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd\2\s*$/;
export function xmlFile(file) {
    return document.test(file) || msbuildProject.test(file);
}
// Keep only the caller's parent context, not an attribute/text tree. Callers
// publish their local results only after the entire document has validated.
export function readXml(file, text, diagnostics, open, close, content) {
    const parser = new SaxesParser({ xmlns: true });
    const stack = [];
    const plist = /\.plist$/i.test(file);
    // Saxes does not fetch resources. Accept the literal Apple declaration only,
    // without an internal subset or any user-defined entities.
    parser.on("doctype", value => {
        if (!plist || !plistDoctype.test(value))
            throw new Error("Unsupported DTD");
    });
    parser.on("opentag", tag => {
        if (stack.length >= 128)
            throw new Error("Excessive XML nesting");
        if (!stack.length && plist && tag.name !== "plist")
            throw new Error("Invalid plist root");
        const end = parser.position;
        const start = text.lastIndexOf("<", end - 1);
        const line = parser.line - (text.slice(start, end).match(/\r\n?|\n/g)?.length ?? 0);
        stack.push(open(tag, { file, start, end, line }, stack.at(-1)));
    });
    if (content) {
        const append = (value) => {
            const element = stack.at(-1);
            if (element !== undefined)
                content(element, value);
        };
        parser.on("text", append);
        parser.on("cdata", append);
    }
    parser.on("closetag", () => {
        const element = stack.pop();
        if (element !== undefined)
            close?.(element, parser.position);
    });
    try {
        parser.write(text).close();
        return true;
    }
    catch {
        const format = msbuildProject.test(file) ? "MSBuild XML" : "XML";
        diagnostics.push(`${file}:${parser.line}: Invalid or unsupported ${format}; file skipped.`);
        return false;
    }
}
const limits = { files: 100, elements: 200, total: 4000, diagnostics: 32 };
function leaf(accept) {
    return { kind: "leaf", value: "", accept };
}
// Consume a dictionary key exactly once, even when its value has the wrong type.
function shortcut(name, parent, add) {
    if (!parent)
        return { kind: "plist" };
    const key = parent.key;
    parent.key = undefined;
    if (parent.kind === "plist" && name === "dict")
        return { kind: "root" };
    if ((parent.kind === "root" || parent.kind === "item") && name === "key") {
        return leaf(value => { parent.key = value; });
    }
    if (parent.kind === "root" && key === "UIApplicationShortcutItems" && name === "array")
        return { kind: "items" };
    if (parent.kind === "items" && name === "dict")
        return { kind: "item" };
    if (parent.kind === "item" && key === "UIApplicationShortcutItemTitle" && name === "string")
        return leaf(add);
    return { kind: "skip" };
}
function identifier(value) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) || sensitiveName.test(value))
        return;
    return plainText(value.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2"));
}
export function xmlActions(files, emit) {
    let count = 0, total = 0;
    for (const [file, text] of files) {
        if (!xmlFile(file) || text.startsWith("\0") || text.length > 512 * 1024)
            continue;
        if (++count > limits.files || total >= limits.total)
            break;
        const project = msbuildProject.test(file), plist = /\.plist$/i.test(file), xaml = /\.xaml$/i.test(file);
        const actions = [];
        const initial = new Set();
        function record(group, source, value, handler) {
            const title = value.length <= 200 && !sensitiveName.test(value) && plainText(value);
            if (title)
                actions.push({ group, title, source, handler });
        }
        const valid = readXml(file, text, [], (tag, source, parent) => {
            if (parent)
                parent.value = undefined; // Only direct, childless text is a label.
            if (actions.length >= limits.elements || total + actions.length >= limits.total)
                return;
            const { local, attributes: a } = tag;
            if (project) {
                if (!parent && local === "Project") {
                    for (const name of a.InitialTargets?.value.split(";") ?? [])
                        initial.add(name.trim().toLowerCase());
                    return { kind: "project" };
                }
                if (parent?.kind === "project" && local === "Target" && !a.BeforeTargets && !a.AfterTargets) {
                    const name = a.Name?.value ?? "";
                    const title = identifier(name);
                    if (title && !initial.has(name.toLowerCase()) && !/^(?:BeforeBuild|AfterBuild|PreBuildEvent|PostBuildEvent)$/i.test(name)) {
                        actions.push({ group: "Build targets", title, source });
                    }
                }
                return { kind: "skip" };
            }
            if (plist)
                return shortcut(tag.name, parent, (value, end) => record("App shortcuts", { ...source, end }, value));
            const element = { kind: local };
            if (!/^(?:Button|ToggleButton|MenuItem|Menu|MenuFlyoutItem)$/i.test(local)
                && !(local === "item" && parent?.kind === "menu"))
                return element;
            const click = a.Click ?? a.Clicked ?? a.OnClick ?? a.onClick ?? a.onclick ?? a["android:onClick"];
            const command = xaml && /^\{Binding\s+(?:Path\s*=\s*)?(\w+)\s*\}$/.exec(a.Command?.value ?? "");
            const handler = click?.value ?? (command ? command[1] : "");
            if (!identifier(handler))
                return element;
            const label = a.Content ?? a.Header ?? a.Text ?? a.Label ?? a.Title ?? a.text ?? a.label ?? a.title
                ?? a["android:text"] ?? a["android:title"];
            // A command binding names a property, not a code-behind click method.
            if (!label)
                return leaf((value, end) => record("Interface", { ...source, end }, value, click?.value));
            record("Interface", source, label.value, click?.value);
            return element;
        }, (element, end) => {
            if (element.value !== undefined)
                element.accept?.(element.value, end);
        }, (element, value) => {
            if (element.value !== undefined)
                element.value = element.value.length + value.length <= 200 ? element.value + value : undefined;
        });
        if (!valid)
            continue;
        total += actions.length;
        for (const action of actions)
            emit(action);
    }
}
export function parseXml(files) {
    const result = emptyParsed();
    let count = 0, total = 0;
    for (const [file, text] of files) {
        // MSBuild projects already have a file drilldown and links in buildGraph.
        if (!document.test(file))
            continue;
        if (++count > limits.files || total >= limits.total || result.diagnostics.length >= limits.diagnostics - 1) {
            result.diagnostics.push("XML diagram limit reached; additional files skipped.");
            break;
        }
        const id = `xml:${file}`;
        const flow = {
            id: `logic:${id}`, name: `XML · ${file}`, kind: "logic", steps: [], edges: [],
            scope: { language: "xml", module: file, containers: [], wrappers: [] },
        };
        let truncated = false;
        const valid = readXml(file, text, result.diagnostics, (tag, source, parent) => {
            if (flow.steps.length >= limits.elements || total + flow.steps.length >= limits.total) {
                truncated = true;
                return;
            }
            const step = {
                id: `${id}:${flow.steps.length}`, kind: parent ? "action" : "entry",
                label: tag.name.length <= 80 ? `<${tag.name}>` : "<element>", source, scope: flow.scope, fields: [],
            };
            flow.steps.push(step);
            if (parent)
                flow.edges.push({ id: `${step.id}:edge`, from: parent.id, to: step.id, source, label: "contains" });
            return step;
        }, (step, end) => {
            // Preserve the opening tag for navigation and the complete element
            // for change detection, without storing any text or attribute values.
            if (end > step.source.end)
                step.members = [{ ...step.source, end }];
        });
        if (!valid)
            continue;
        if (truncated)
            result.diagnostics.push(`${file}: XML element limit reached; some elements omitted.`);
        total += flow.steps.length;
        result.steps.push({
            id, kind: "action", label: `XML · ${file}`, scope: flow.scope, source: flow.steps[0].source,
            fields: [], opens: flow.id,
        });
        result.logic.push(flow);
    }
    return result;
}
