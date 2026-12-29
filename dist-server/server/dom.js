import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";
import { emptyParsed } from "../shared.js";
import { inlineStyleLabel, ruleLimit, styleRules } from "./domCss.js";
import { answered, formChecks } from "./experienceChecks.js";
import { plainText } from "./plainText.js";
const pageLimit = 160, matchLimit = 160, linkLimit = 100, fileLimit = 100;
const markupLimit = 4096;
const interactionLimit = 40, checkLimit = 10;
const inlineEvent = /^on(click|dblclick|change|input|submit|reset|load|error|focus|blur|keydown|keyup|mouseover|mouseout|pointerdown|pointerup)$/;
export const ejsFile = /\.ejs$/i;
export function domFile(file) {
    return /\.(?:html?|css)$/i.test(file) || ejsFile.test(file);
}
// Two static views of the same template. Preserve UTF-16 positions and line
// breaks, including across split control blocks. Never render or load includes.
export function ejsSource(text, view) {
    const blank = (s) => s.replace(/[^\r\n\u2028\u2029]/g, " ");
    let result = "", cursor = 0;
    for (let start; (start = text.indexOf("<%", cursor)) !== -1;) {
        const close = text.indexOf("%>", start + 2);
        if (close === -1)
            return;
        const html = text.slice(cursor, start);
        cursor = close + 2;
        const tag = text.slice(start, cursor);
        const mode = tag[2];
        if (view === "markup") {
            result += html + blank(tag);
        }
        else {
            result += blank(html);
            if (mode === "#" || mode === "%" || /^<%_?\s*\/\/[^\r\n\u2028\u2029]*$/.test(tag)) {
                result += blank(tag);
                continue;
            }
            const output = mode === "=" || mode === "-";
            const open = output || mode === "_" ? 3 : 2;
            const end = tag.length > open + 2 && /[-_]/.test(tag.at(-3)) ? tag.length - 3 : tag.length - 2;
            const code = tag.slice(open, end);
            // Group output expressions (including object literals); keep adjacent
            // scriptlets separate even if the template fits on a single line.
            const tail = output ? ");" : /[;{}]\s*$/.test(code) ? "" : ";";
            result += (output ? "  (" : " ".repeat(open)) + code + tail.padEnd(tag.length - end);
        }
    }
    return result + (view === "markup" ? text.slice(cursor) : blank(text.slice(cursor)));
}
function location(file, span) {
    return { file, line: span.startLine, start: span.startOffset, end: span.endOffset };
}
function connect(flow, from, to, label, source = to.source) {
    flow.edges.push({ id: `${flow.id}:edge:${flow.edges.length}`, from: from.id, to: to.id, label, source });
}
function add(flow, parent, label, source, relation) {
    const step = {
        id: `${flow.id}:node:${flow.steps.length}`, kind: "action", label, source, fields: [], scope: flow.scope,
    };
    flow.steps.push(step);
    connect(flow, parent, step, relation);
    return step;
}
function elementLabel({ name, attribs }, dynamic) {
    const identifier = /^[a-z_][\w-]{0,39}$/i;
    const tag = identifier.test(name) ? name : "element";
    if (dynamic)
        return `<${tag}> (dynamic attributes)`;
    const id = attribs.id && identifier.test(attribs.id) ? "#" + attribs.id : "";
    const classes = (attribs.class ?? "").split(/\s+/, 3).filter(s => identifier.test(s));
    return `<${tag}${id}${classes.map(s => "." + s).join("")}>`;
}
// URL resolution only: never fetch a document, read a path or expose a query.
function localUrl(value, base) {
    if (!base || /^[a-z][\w+.-]*:|^\/\/|[\\\x00-\x1f]/i.test(value.trim()))
        return;
    const url = URL.parse(value, base);
    if (url?.origin === base.origin)
        return url;
}
const hiddenStyle = /(?:^|[;{])\s*(?:display\s*:\s*none|(?:content-)?visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?%?)\s*(?:!\s*important\s*)?(?:[;}]|$)/i;
const unknown = { status: "unknown", result: "What happens next is unclear." };
function ancestor(element, match) {
    for (let p = element.parent; p; p = p.parent) {
        if (adapter.isElementNode(p) && match(p))
            return p;
    }
}
function hasBubblingHandler(target, event) {
    return target.attribs[event] !== undefined || !!ancestor(target, parent => parent.attribs[event] !== undefined);
}
function visibleText(element, hidden) {
    if (hidden.has(element) || /^(input|textarea|select|output|svg)$/.test(element.name))
        return "";
    return element.children.map(child => adapter.isTextNode(child) ? child.data
        : adapter.isElementNode(child) ? visibleText(child, hidden) : "").join("");
}
function numberLimit(value) {
    // Keep the displayed bound in ordinary decimal notation, without rounding.
    if (value && value.length <= 15 && /^-?(?:\d+|\d*\.\d{1,6})$/.test(value))
        return Number(value);
}
function submission(form, button, controls, scripted) {
    const a = button.attribs, f = form.attribs;
    const action = (a.formaction ?? f.action ?? "").replace(/[\t\r\n]/g, "").trim();
    // A submitter can live outside its form, so the two events bubble separately.
    const intercepted = scripted || hasBubblingHandler(button, "onclick") || hasBubblingHandler(form, "onsubmit")
        || controls.some(({ element }) => Object.keys(element.attribs).some(key => inlineEvent.test(key)))
        || /^dialog$/i.test(a.formmethod ?? f.method) || /^(?!https?:)[a-z][\w+.-]*:/i.test(action);
    const fields = f.novalidate !== undefined || a.formnovalidate !== undefined ? [] : controls;
    const checks = [];
    let incomplete = false, preview, optional = false;
    for (const { element, label } of fields) {
        const attrs = element.attribs;
        const type = element.name === "input" ? (attrs.type ?? "text").toLowerCase() : element.name;
        const required = attrs.required !== undefined;
        if (attrs.pattern !== undefined || attrs.minlength || attrs.maxlength
            || !/^(text|search|tel|password|textarea|select|checkbox|file|number)$/.test(type)) {
            incomplete = true;
        }
        if (!label) {
            if (required || type === "number")
                incomplete = true;
            continue;
        }
        if (type !== "number") {
            if (required && type === "checkbox")
                checks.push({
                    question: `Is “${label}” checked?`, yes: "You checked the box.", no: `Check “${label}” to continue.`,
                });
            else if (required && type !== "radio")
                checks.push({
                    question: `Did you fill in “${label}”?`, yes: "You filled in the required field.", no: `Fill in “${label}” to continue.`,
                });
            continue;
        }
        const min = numberLimit(attrs.min), max = numberLimit(attrs.max);
        if ((attrs.min && min === undefined) || (attrs.max && max === undefined)
            || (min !== undefined && max !== undefined && min > max)) {
            incomplete = true;
            if (required)
                checks.push(...formChecks(label, true, undefined, undefined, true));
            continue;
        }
        // The default increment is one, based at the minimum, initial value or zero.
        const base = min ?? (attrs.value ? numberLimit(attrs.value) : 0);
        const any = attrs.step?.toLowerCase() === "any";
        const whole = !any && (!attrs.step || numberLimit(attrs.step) === 1) && Number.isInteger(base);
        if (!whole && !any)
            incomplete = true;
        const numeric = formChecks(label, required, min, max, !whole);
        if (fields.length === 1 && numeric.length) {
            preview = label;
            optional = !required;
            if (optional)
                checks.push({
                    question: `Did you fill in “${label}”?`, yes: "You entered a number.",
                    no: "You can leave this blank.", rule: { op: "present" },
                });
        }
        for (const check of numeric) {
            const prefix = required || preview ? `“${label}”` : `If you filled in “${label}”`;
            const question = check.rule?.op === "present" ? check.question : `${prefix}: ${check.question}`;
            checks.push({ ...check, question, rule: preview ? check.rule : undefined });
        }
    }
    if (checks.length > checkLimit)
        incomplete = true;
    const end = intercepted || incomplete ? unknown : { status: "neutral", result: "The form is sent." };
    const steps = [], paths = [];
    for (const check of checks.slice(0, checkLimit)) {
        const stop = optional && !steps.length ? end : { status: "stopped", result: "The form isn’t sent." };
        paths.push({ steps: [...steps, answered(check, false)], ...stop });
        steps.push(answered(check, true));
    }
    paths.push({ steps, ...end });
    if (incomplete)
        return { paths, partial: true };
    return preview && !intercepted ? { paths, input: { label: preview } } : { paths };
}
function addInteraction(out, page, title, details) {
    const index = out.experiences.length;
    if (index >= interactionLimit)
        return;
    const id = `page-${index}`;
    out.experiences.push({ id, title, action: `Choose “${title}”.`, ...details });
    if (details.paths.some(path => path.status !== "unknown" || path.steps.length))
        out.actions.get(page).push(id);
}
function pageInteractions(out, page, elements, hidden) {
    out.actions.set(page, []);
    const nodes = [...elements.keys()];
    const forms = new Map();
    const labels = new Map();
    const text = (el) => plainText(visibleText(el, hidden));
    for (const el of nodes) {
        const a = el.attribs;
        if (a.hidden !== undefined || a.inert !== undefined || /^true$/i.test(a["aria-hidden"])
            || /^(script|style|template|noscript|datalist|head)$/.test(el.name)
            || (/^(dialog|details)$/.test(el.name) && a.open === undefined)
            || hiddenStyle.test(a.style) || ancestor(el, p => hidden.has(p)))
            hidden.add(el);
        if (el.name === "form")
            forms.set(el, []);
    }
    let headingLevel = 7;
    for (const el of nodes) {
        if (/^h[1-6]$/.test(el.name) && Number(el.name[1]) < headingLevel) {
            const heading = text(el);
            if (heading) {
                headingLevel = Number(el.name[1]);
                out.headings.set(page, heading);
            }
        }
        if (el.name === "label" && el.attribs.for) {
            const label = text(el);
            if (label)
                labels.set(el.attribs.for, label);
        }
    }
    const formOf = (el) => el.attribs.form !== undefined
        ? nodes.find(p => p.name === "form" && p.attribs.id === el.attribs.form)
        : ancestor(el, p => p.name === "form");
    const disabled = (el) => el.attribs.disabled !== undefined || /^true$/i.test(el.attribs["aria-disabled"])
        || ancestor(el, p => (p.name === "fieldset" && p.attribs.disabled !== undefined) || /^true$/i.test(p.attribs["aria-disabled"]));
    for (const el of nodes) {
        if (!/^(input|select|textarea)$/.test(el.name) || disabled(el)
            || /^(hidden|button|submit|reset|image)$/i.test(el.attribs.type))
            continue;
        if (el.attribs.readonly !== undefined && el.name !== "select" && !/^(checkbox|radio|file)$/i.test(el.attribs.type))
            continue;
        const form = formOf(el);
        if (!form)
            continue;
        const wrapper = ancestor(el, p => p.name === "label" && p.attribs.for === undefined);
        const label = hidden.has(el) ? undefined : labels.get(el.attribs.id) ?? (wrapper && text(wrapper));
        forms.get(form)?.push({ element: el, label });
    }
    const scripted = nodes.some(el => el.name === "script" && !/json/i.test(el.attribs.type));
    for (const [el, step] of elements) {
        if (!/^(a|button|input)$/.test(el.name) || hidden.has(el) || disabled(el))
            continue;
        const a = el.attribs;
        if (el.name === "a") {
            if (!step.opens || a.download !== undefined || out.links.length >= linkLimit)
                continue;
            const title = text(el);
            if (!title)
                continue;
            if (scripted || hasBubblingHandler(el, "onclick")) {
                addInteraction(out, page, title, { paths: [{ steps: [], ...unknown }] });
            }
            else
                out.links.push({ page, title, target: step.opens });
            continue;
        }
        const type = (a.type ?? "submit").toLowerCase();
        if (el.name === "input" && !/^(submit|button|reset)$/.test(a.type))
            continue;
        const title = el.name === "input" ? plainText(a.value ?? "") : text(el);
        if (!title || out.experiences.length >= interactionLimit)
            continue;
        const form = formOf(el);
        if (form && type === "submit")
            addInteraction(out, page, title, submission(form, el, forms.get(form), scripted));
        else if (a.onclick !== undefined)
            addInteraction(out, page, title, { paths: [{ steps: [], ...unknown }] });
        else if (form && type === "reset") {
            const end = scripted || form.attribs.onreset !== undefined ? unknown
                : { status: "neutral", result: "The form returns to its original values." };
            addInteraction(out, page, title, { paths: [{ steps: [], ...end }] });
        }
    }
}
function buildPage(files, page, units, result, warn, interactions) {
    const { owner, flow } = page;
    const file = owner.source.file;
    const original = files.get(file);
    const template = ejsFile.test(file);
    const text = template ? ejsSource(original, "markup") : original;
    if (text === undefined) {
        warn("Unclosed EJS tag; template skipped.");
        return;
    }
    if (text.split("<", markupLimit + 2).length > markupLimit + 1) {
        warn("Skipped oversized HTML document (markup limit).");
        return;
    }
    const document = parse(text, {
        treeAdapter: adapter, sourceCodeLocationInfo: true, scriptingEnabled: false,
        onParseError(error) {
            if (error.code !== "missing-doctype")
                warn("Recovered from malformed HTML.");
        },
    });
    const elements = new Map();
    const hidden = new Set();
    let truncated = false;
    function visit(element, parent) {
        // Implied html/body/tbody nodes participate in matching but have no source.
        const tag = adapter.getNodeSourceCodeLocation(element)?.startTag;
        if (tag) {
            if (flow.steps.length >= pageLimit) {
                truncated = true;
                warn(`DOM step limit (${pageLimit}) reached.`);
                return;
            }
            const dynamic = template && original.slice(tag.startOffset, tag.endOffset).includes("<%");
            parent = add(flow, parent, elementLabel(element, dynamic), location(file, tag), "contains");
            elements.set(element, parent);
        }
        for (const child of element.children) {
            if (adapter.isElementNode(child))
                visit(child, parent);
        }
    }
    for (const child of document.children) {
        if (adapter.isElementNode(child))
            visit(child, flow.steps[0]);
    }
    // Conditional markup and dynamic attributes cannot establish navigation,
    // CSS matches or user-visible form outcomes without rendering the template.
    if (template)
        return;
    const documentUrl = new URL(file.split("/").map(encodeURIComponent).join("/"), "https://project.invalid/");
    const baseTag = [...elements.keys()].find(el => el.name === "base" && el.attribs.href !== undefined);
    const base = baseTag ? localUrl(baseTag.attribs.href, documentUrl) : documentUrl;
    const linked = new Set();
    function reference(step, value, label, source, css) {
        const url = localUrl(value, base);
        if (!url)
            return;
        let path;
        try {
            path = decodeURIComponent(url.pathname.slice(1));
        }
        catch {
            return;
        }
        const target = units.get(path);
        if (!target || (target.owner.scope?.language === "css") !== css) {
            if (css)
                warn("Linked stylesheet not found in indexed files.");
            return;
        }
        if (target === page)
            return;
        step.opens = target.flow.id;
        const key = `${label}:${target.owner.id}`;
        if (linked.has(key))
            return;
        linked.add(key);
        if (result.links.length < linkLimit) {
            result.links.push({
                id: `dom:link:${result.links.length}`, from: owner.id, to: target.owner.id, source, label,
            });
        }
        else
            warn(`DOM dependency limit (${linkLimit}) reached.`);
        return target;
    }
    let rules = 0, matches = 0;
    function apply(parent, sheet) {
        for (const rule of sheet) {
            if (rules >= ruleLimit || matches >= matchLimit) {
                truncated = true;
                warn("CSS rule or match limit reached for this page.");
                return;
            }
            rules++;
            const step = add(flow, parent, rule.label, rule.source, "defines");
            step.scope = { language: "css", module: rule.source.file, containers: [], wrappers: [] };
            if (!rule.matches)
                continue;
            const { file, start, end } = rule.source;
            const hides = interactions && hiddenStyle.test(files.get(file).slice(start, end));
            for (const [element, target] of elements) {
                if (!rule.matches(element))
                    continue;
                if (matches === matchLimit) {
                    truncated = true;
                    warn(`CSS match limit (${matchLimit}) reached.`);
                    return;
                }
                if (hides)
                    hidden.add(element);
                connect(flow, step, target, "matches", rule.source);
                matches++;
            }
        }
    }
    for (const [element, step] of elements) {
        const { name, attribs } = element;
        const loc = adapter.getNodeSourceCodeLocation(element);
        const attribute = (key) => loc.attrs?.[key] ? location(file, loc.attrs[key]) : step.source;
        if (name === "style" && (!attribs.type || /^text\/css$/i.test(attribs.type))) {
            const origin = { ...step.source, start: loc.startTag.endOffset, line: loc.startTag.endLine };
            const css = text.slice(origin.start, loc.endTag?.startOffset ?? loc.endOffset);
            apply(step, styleRules(css, origin, warn));
        }
        else if (name === "link" && attribs.href && /(?:^|\s)stylesheet(?:\s|$)/i.test(attribs.rel ?? "")) {
            const sheet = reference(step, attribs.href, "stylesheet", attribute("href"), true);
            if (sheet)
                apply(step, sheet.rules);
        }
        else if (name === "a" && attribs.href !== undefined) {
            step.label += " Follow link";
            reference(step, attribs.href, "navigates", attribute("href"), false);
        }
        else if (name === "form") {
            const method = /^(post|dialog)$/i.test(attribs.method) ? attribs.method.toUpperCase() : "GET";
            step.label += ` Submit form (${method})`;
            if (attribs.action && method !== "DIALOG") {
                reference(step, attribs.action, `submits ${method}`, attribute("action"), false);
            }
        }
        for (const key of Object.keys(attribs)) {
            if (key !== "style" && !inlineEvent.test(key))
                continue;
            if (flow.steps.length - rules >= pageLimit) {
                warn(`DOM step limit (${pageLimit}) reached.`);
                break;
            }
            if (key === "style")
                add(flow, step, inlineStyleLabel(attribs.style, warn), attribute(key), "style");
            else
                add(flow, step, `Inline ${key} handler`, attribute(key), "event");
        }
    }
    if (interactions && !truncated)
        pageInteractions(interactions, flow.id, elements, hidden);
}
export function parseDom(files, experiences) {
    const result = emptyParsed();
    const units = new Map();
    const diagnostics = new Set();
    const report = (file) => (message) => diagnostics.add(`${file}: ${message}`);
    // Only file-level owners enter projections. Keep DOM trees and selectors
    // inside their drill-down flows so journeys never expand every matched node.
    for (const [file, text] of files) {
        if (!domFile(file))
            continue;
        if (units.size === fileLimit) {
            diagnostics.add(`DOM file limit (${fileLimit}) reached; additional pages and stylesheets skipped.`);
            break;
        }
        const css = /\.css$/i.test(file);
        const id = `dom:${encodeURIComponent(file)}`;
        const source = { file, line: 1, start: 0, end: text.length };
        const owner = {
            id, kind: css ? "action" : "entry", label: `${css ? "Stylesheet" : ejsFile.test(file) ? "EJS template" : "Page"} ${file}`,
            source, fields: [], opens: `logic:${id}`,
            scope: { language: css ? "css" : "html", module: file, containers: [], wrappers: [] },
        };
        const flow = {
            id: owner.opens, kind: "logic", name: `${css ? "CSS" : "DOM"} · ${file}`, scope: owner.scope,
            steps: [{ ...owner, id: `${id}:root`, kind: "entry", opens: undefined }], edges: [],
        };
        const rules = css ? styleRules(text, source, report(file)) : [];
        for (const rule of rules)
            add(flow, flow.steps[0], rule.label, rule.source, "defines");
        units.set(file, { owner, flow, rules });
        result.steps.push(owner);
        result.logic.push(flow);
        if (!css)
            result.entries.push(owner);
    }
    const interactions = experiences && { experiences: [], headings: new Map(), actions: new Map(), links: [] };
    for (const [file, unit] of units) {
        if (unit.owner.scope?.language === "html")
            buildPage(files, unit, units, result, report(file), interactions);
    }
    if (interactions) {
        // Register every navigation before resolving its choices: a destination
        // can offer a later link, including one back to the starting page.
        const destinations = new Map();
        for (const { page, title, target } of interactions.links) {
            const heading = interactions.headings.get(target);
            if (!heading)
                continue;
            const path = { steps: [], status: "neutral", result: `The “${heading}” page opens.` };
            addInteraction(interactions, page, title, { paths: [path] });
            destinations.set(path, target);
        }
        for (const [path, target] of destinations) {
            const next = interactions.actions.get(target);
            if (next?.length)
                path.next = next;
        }
        experiences?.push(...interactions.experiences);
    }
    result.diagnostics = [...diagnostics];
    return result;
}
