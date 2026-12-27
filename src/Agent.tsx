// The model-backed chat. The app renders it only when the server runs the agent.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, Layers, MessageSquarePlus, Sparkles } from "lucide-react";
import { locationKey, questionScope, type Answer, type GraphLocation } from "../shared.js";
import { AnswerText } from "./AnswerText.js";
import { locationOf, request } from "./api.js";

export type Turn = Answer & { question: string; id: string };

const referenceRequest = /\b(references?|sources?|citations?|where|which files?)\b/i;

export function Conversation({ revision, context, section, subject, online, disabled, jump, canvas, hidden, clearStory, explain }: {
  revision: string; context: GraphLocation[]; section: string; subject: string; online: boolean;
  disabled: boolean; jump: (loc: GraphLocation) => void; canvas: (turn: Turn) => void; hidden: boolean;
  clearStory: () => void; explain?: { id: number; prompt: string };
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [asking, setAsking] = useState("");
  const [error, setError] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  // Follow typed text only while the reader is at the bottom of the log.
  const atEnd = useRef(true);
  function scrollToEnd() {
    if (log.current && atEnd.current) log.current.scrollTop = log.current.scrollHeight;
  }
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (log.current && !hidden) log.current.scrollTop = log.current.scrollHeight;
  }, [turns, asking, hidden]);
  async function send(prompt: string, simplify = false) {
    if (!prompt || controller.current || disabled) return;
    const scope = questionScope(prompt);
    const previous = scope === "followUp" ? turns.at(-1) : undefined;
    const history = turns.slice(-10).map(({ question, answer }) => ({ question, answer }));
    if (online && !confirm(`Send this question, ${history.length ? "earlier questions and answers from this chat, " : ""}parsed symbols, accesses and relevant diagram steps to OpenAI? The model can request up to six index searches or focused reads, then include a temporary diagram in the same answer.`)) return;
    const requestController = new AbortController();
    controller.current = requestController;
    atEnd.current = true;
    setAsking(prompt); setText(""); setError("");
    try {
      const result = await request<Answer>("ask", { revision, section, prompt, allowOnline: online, simplify,
        context: scope === "search" ? [] : previous ? previous.hits.map(locationOf) : context,
        history }, requestController.signal);
      const turn: Turn = { ...result, question: prompt, id: crypto.randomUUID() };
      setTurns(prev => [...prev.slice(-19), turn]);
      if (simplify && turn.story) canvas(turn);
    } catch {
      if (!requestController.signal.aborted) { setError("Couldn’t read this graph. Reload and try again."); setText(prompt); }
    } finally {
      controller.current = null;
      setAsking("");
    }
  }
  const runExplain = useEffectEvent((prompt: string) => { void send(prompt, true); });
  useEffect(() => {
    if (explain) runExplain(explain.prompt);
  }, [explain]);
  return <div className="conversation" hidden={hidden}>
    <div className="subject"><span title={subject}>{subject}</span>
      <button aria-label="New conversation" title="New conversation" disabled={!!asking || disabled}
        onClick={() => { setTurns([]); setText(""); setError(""); clearStory(); }}><MessageSquarePlus size={16}/></button>
    </div>
    <div className="messages" ref={log} role="log" aria-label="Conversation"
      onScroll={({ currentTarget: el }) => { atEnd.current = el.scrollHeight - el.clientHeight - el.scrollTop < 10; }}>
      {!turns.length && !asking && <div className="welcome">
        <Sparkles size={23}/><h2>Ask DecodeGraph</h2>
        <p>Explore this flow or find another one. Answers link back to the steps behind them.</p>
        {["What happens in this flow?", "What could stop this action?", "Which workflows use this step?"].map(q =>
          <button className="wide" disabled={disabled} key={q} onClick={() => void send(q)}>{q}</button>)}
      </div>}
      {turns.map(turn => <article key={turn.id}>
        <p className="bubble">{turn.question}</p>
        <strong><Sparkles size={14}/> DecodeGraph</strong>
        <AnswerText text={turn.answer} grow={scrollToEnd}/>
        {turn.uncertain && <small>{turn.fallback ? "Search results only" : "Contains inferred or incomplete connections"}</small>}
        {!!turn.hits.length && <details className="citations" open={turn.fallback || referenceRequest.test(turn.question)}>
          <summary>References ({turn.hits.length})</summary>
          {turn.hits.map(hit => <button className="citation" key={locationKey(hit)} disabled={disabled} onClick={() => jump(hit)}>
            <span>{hit.label}<small>{hit.source.file}:{hit.source.line}</small></span><ArrowUpRight size={14}/></button>)}
        </details>}
        {(turn.flow || turn.story) && <button className="wide" disabled={disabled || !!asking}
          onClick={() => turn.flow ? jump(turn.flow) : canvas(turn)}><Layers size={15}/>Show on canvas</button>}
      </article>)}
      {asking && <><p className="bubble">{asking}</p><p role="status">Searching the index and reading relevant steps…</p></>}
      {error && <p role="alert">{error}</p>}
    </div>
    <form onSubmit={e => {e.preventDefault(); void send(text.trim());}}>
      <textarea aria-label="Ask DecodeGraph" placeholder="Ask about the code…" rows={2} maxLength={1000} value={text}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(text.trim()); }
        }}/>
      <div><small>{online ? "Online · OpenAI" : "Local model"} · Saved source</small>
        {asking ? <button type="button" onClick={() => controller.current?.abort()}>Stop</button> :
          <button className="primary" disabled={!text.trim() || disabled} aria-label="Send question"><ArrowUp size={16}/></button>}</div>
    </form>
  </div>;
}
