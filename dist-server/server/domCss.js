import { compile } from "css-select";
import postcss from "postcss";
export const ruleLimit = 80;
// Disable even local source-map loading; only the indexed text is trusted.
function parseCss(text, warn) {
    try {
        return postcss.parse(text, { map: false });
    }
    catch {
        warn("Could not parse CSS.");
    }
}
export function inlineStyleLabel(text, warn) {
    const root = parseCss(text, warn);
    if (!root)
        return "Inline style";
    const count = root.nodes.filter(node => node.type === "decl").length;
    return `Inline style (${count} declaration${count === 1 ? "" : "s"})`;
}
// Keep selector arguments, attribute values, comments and declaration contents
// out of the graph. Never interpolate parser errors: they include source text.
function selectorLabel(selector) {
    const prefix = selector.split("[", 1)[0];
    if (!/^[\w.#*:,+>\s-]*$/.test(prefix) || /[\w-]{41}/.test(prefix))
        return "CSS rule";
    return `CSS ${prefix.replace(/\s+/g, " ")}${prefix === selector ? "" : "[…]"}`;
}
function matcher(selector) {
    // No recursive pseudos, reverse traversal or general sibling chains.
    // Limit groups and combinators before handing work to the selector engine.
    if (selector.length > 160 || /[\\()<&]|~(?![=])/.test(selector)
        || selector.split(",").length > 8 || selector.split(/[\s>+]+/).length > 12)
        return;
    try {
        return compile(selector, { relativeSelector: false });
    }
    catch {
        return;
    }
}
export function styleRules(text, origin, warn) {
    const rules = [];
    const base = origin.start + Number(/^[\uFEFF\uFFFE]/.test(text));
    const root = parseCss(text, warn);
    if (!root)
        return rules;
    try {
        root.walkRules(rule => {
            if (rules.length === ruleLimit) {
                warn(`CSS rule limit (${ruleLimit}) reached.`);
                return false;
            }
            let conditional = false;
            for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
                if (parent.type === "atrule" && /keyframes$/i.test(parent.name))
                    return;
                if (parent.type !== "atrule" || !/^(media|supports|container|layer)$/i.test(parent.name)) {
                    warn("Skipped nested or unsupported CSS rules.");
                    return;
                }
                conditional ||= parent.name.toLowerCase() !== "layer";
            }
            const { start, end } = rule.source;
            const source = {
                file: origin.file, line: origin.line + start.line - 1,
                start: base + start.offset, end: base + end.offset,
            };
            const matches = matcher(rule.selector);
            if (!matches)
                warn("Skipped unsupported or overly complex CSS selector.");
            const label = matches ? selectorLabel(rule.selector) : "CSS rule (not matched)";
            rules.push({ source, label: conditional ? `${label} (conditional)` : label, matches });
        });
    }
    catch {
        warn("Could not parse CSS stylesheet.");
    }
    return rules;
}
