// Only visible, short interface copy belongs in a walkthrough. Do not turn
// missing text into a label by falling back to a code or file identifier.
export function plainText(value) {
    const text = value.replace(/\s+/gu, " ").trim();
    if (!text || text.length > 160 || !/\p{L}/u.test(text))
        return;
    if (/[\p{Cc}\p{Cf}<>{}[\]`\\_=]|::|=>|https?:|www\.|\w\/\w|\w\.\p{L}|\w\(|[a-z][A-Z][a-z]|[\w-]{32,}/u.test(text))
        return;
    if (/\b(?:secret|token|bearer|passwd|password|credential|api.?key|private.?key|exception|undefined|null|localhost|stack trace)\b/i.test(text))
        return;
    return text;
}
