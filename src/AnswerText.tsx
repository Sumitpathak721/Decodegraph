import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";

// Model answers are untrusted: build elements only, never HTML or links.
const inline = /`([^`\n]*)`|(?<![\w/*])\*\*(?=[\w`("'[])(.+?)(?<=\S)\*\*|(?<![\w*])\*(?![\s*])([^*]*?[^\s*])\*(?![\w*])/gs;
// What is typed at once: a word with its list or heading marker, keeping code
// and bold spans whole so half-typed markers never show.
const chunk = /\s*(?:(?:[-+*•]|\d+[.)]|#{1,6})[ \t]+)?(?:`[^`\n]*`|\*\*(?=\S)[^*]+(?<=\S)\*\*|\S)+/g;

function spans(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(inline)) {
    const [whole, code, bold, italic] = match, key = match.index;
    out.push(text.slice(last, key));
    if (code !== undefined) out.push(<code key={key}>{code}</code>);
    else if (bold !== undefined) out.push(<strong key={key}>{spans(bold)}</strong>);
    else out.push(<em key={key}>{spans(italic)}</em>);
    last = key + whole.length;
  }
  out.push(text.slice(last));
  return out;
}

type Block = { type: "p" | "h4" | "pre" | "ul" | "ol"; lines: string[]; start?: number };

function blocks(text: string) {
  const out: Block[] = [];
  let open: Block | undefined;
  for (const line of text.split("\n")) {
    if (/^\s*```[^`]*$/.test(line)) {
      if (open?.type === "pre") open = undefined;
      else out.push(open = { type: "pre", lines: [] });
      continue;
    }
    if (open?.type === "pre") { open.lines.push(line); continue; }
    // A blank line ends a paragraph, not a list, so numbering carries on.
    if (!line.trim()) { if (open?.type === "p") open = undefined; continue; }
    const heading = /^\s*#{1,6}\s+(.*)/.exec(line), item = /^\s*(?:[-*+•]|(\d+)[.)])\s+(.*)/.exec(line);
    const type = heading ? "h4" : item ? item[1] ? "ol" : "ul" : "p";
    if (open?.type !== type || type === "h4") {
      out.push(open = { type, lines: [], start: item?.[1] ? Number(item[1]) : undefined });
    }
    open.lines.push(heading?.[1] ?? item?.[2] ?? line);
  }
  return out;
}

function Markdown({ text }: { text: string }) {
  return blocks(text).map(({ type, lines, start }, i) => {
    if (type === "pre") return <pre key={i}><code>{lines.join("\n")}</code></pre>;
    if (type === "ul" || type === "ol") {
      const items = lines.map((line, j) => <li key={j}>{spans(line)}</li>);
      return type === "ul" ? <ul key={i}>{items}</ul> : <ol key={i} start={start}>{items}</ol>;
    }
    const Tag = type;
    return <Tag key={i}>{spans(lines.join("\n"))}</Tag>;
  });
}

// Types the answer out word by word. `grow` lets the log follow the new text.
export function AnswerText({ text, grow }: { text: string; grow: () => void }) {
  const words = useMemo(() => text.match(chunk) ?? [], [text]);
  const [count, setCount] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? words.length : 1);
  const finished = count >= words.length;
  const follow = useEffectEvent(grow);
  useEffect(() => {
    if (finished) return;
    const timer = window.setInterval(() => setCount(n => n + 1), 40);
    return () => clearInterval(timer);
  }, [finished]);
  useEffect(() => follow(), [count]);
  return <div className="answer">
    <div className="sr-only"><Markdown text={text}/></div>
    <div aria-hidden="true"><Markdown text={finished ? text : words.slice(0, count).join("")}/></div>
    {!finished && <button type="button" onClick={() => setCount(words.length)}>Show all</button>}
  </div>;
}
