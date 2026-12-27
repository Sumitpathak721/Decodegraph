import assert from "node:assert/strict";
import test from "node:test";
import type { Snapshot } from "../shared.js";
import { analyze } from "../server/analyze.js";
import { graphReader } from "../server/graph.js";
import type { Chat } from "../server/model.js";
import { ask } from "../server/story.js";

function snapshot(code: string): Snapshot {
  return { ...analyze(new Map([
    ["private/handler.ts", code],
    ["private/catalog.ts", "export declare function computeTotal(n: InternalPrice): number;"],
  ])), project: "test", projectId: "test", fileCount: 2, revision: "1" };
}

type Fact = { id?: string; name: string; kind?: string; as?: string };
type Data = {
  evidence: { label: string; readId: string; flowId: string; reads?: Fact[]; writes?: Fact[]; parameters?: Fact[] }[];
  results: { op: string; nodes: number[]; edges: { from: number; to: number; label: string }[]; partial: boolean }[];
};
const done = { op: "done", query: "", target: "both", flowId: "" };
const read = (flowId: string) => ({ ...done, op: "read", flowId });
const grep = (query: string) => ({ ...done, op: "grep", query });

test("grep-only answers cannot turn mutually exclusive returns into a sequence", async () => {
  const project = snapshot("function choose(flag: boolean) { if (flag) return 'yes'; return 'no'; }");
  const chat: Chat = { provider: "ollama", model: "mock", fetch: async (_, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const data = JSON.parse(messages.at(-1).content);
    const result = data.remaining ? data.results.length ? done : grep("return") : {
      answer: "Choose an outcome.", title: "Outcome", uncertain: false, citations: [0], flowchart: "",
      nodes: data.results[0].nodes.map((index: number) => ({ label: "Outcome", detail: "Return", origins: [index] })),
      edges: [{ from: 0, to: 1, label: "then" }],
    };
    return Response.json({ message: { content: JSON.stringify(result) } });
  } };
  const answer = await ask(graphReader(async () => project), chat, {
    prompt: "UnmatchedTermxyz", history: [], context: [], allowOnline: false,
  });
  assert.equal(answer.story?.diagram.steps.length, 2);
  assert.deepEqual(answer.story.diagram.edges.map(e => e.label), ["Inferred: otherwise"]);
  assert.ok(answer.uncertain);
});

async function investigate(project: Snapshot, prompt: string, choose: (data: Data) => object) {
  const prompts: Data[] = [];
  const chat: Chat = { provider: "ollama", model: "mock", fetch: async (_, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const data = JSON.parse(messages.at(-1).content);
    prompts.push(data);
    const result = data.remaining ? choose(data) : {
      answer: "Compute the total.", title: "Total", uncertain: false, citations: [0], flowchart: "",
      nodes: [{ label: "Calculate", detail: "Check the inputs.", origins: [0] }], edges: [],
    };
    return Response.json({ message: { content: JSON.stringify(result) } });
  } };
  const reader = graphReader(async () => project);
  const answer = await ask(reader, chat, { prompt, history: [], context: [], allowOnline: false });
  assert.ok(answer.story);
  return { prompts, last: prompts.at(-1)!, answer };
}

const aliased = `import { computeTotal as plus } from "./catalog.js";
  export function post(flag: boolean) {
    ${"unrelatedSetup(); ".repeat(60)}
    if (flag) return plus("privateValue");
    return false;
  }`;

test("grep refreshes a previously capped binding list without duplicating steps", async () => {
  const project = snapshot(`function select(a,b,c,d,e,f,lastItem) { return a+b+c+d+e+f+lastItem; }`);
  const { last } = await investigate(project, "UnmatchedTermxyz", ({ results }) =>
    !results.length ? grep("return") : results.length === 1 ? grep("lastItem") : done);
  const returns = last.evidence.filter(e => e.label.startsWith("return"));
  assert.equal(returns.length, 1);
  assert.ok(returns[0].reads?.some(r => r.name === "lastItem"));
});

test("initial symbol search joins a declaration to its aliased use and reads only the surrounding branch", async () => {
  const project = snapshot(aliased);
  const flow = project.flows.find(f => f.kind === "logic")!;
  const site = flow.steps.find(s => s.label.includes("plus("))!;
  // Model the JSON round-trip: no shared object identity or duplicated Step.reads.
  for (const step of flow.steps) delete step.reads;
  const { prompts, last, answer } = await investigate(structuredClone(project), "Where is computeTotal used?",
    ({ evidence, results }) => results.length ? done : read(evidence[0].readId));
  assert.equal(prompts[0].evidence.length, 1);
  const [use] = prompts[0].evidence[0].reads!;
  assert.equal(use.name, "computeTotal");
  assert.equal(use.as, "plus");
  assert.match(use.id!, /^v\d+$/);
  assert.equal(answer.hits[0].stepId, site.id);
  assert.equal(answer.story!.references.s0.origins[0].flowId, flow.id);
  assert.equal(answer.story!.partial, true);
  assert.equal(last.evidence.length, 3);
  assert.deepEqual(last.results[0].edges.map(e => [last.evidence[e.from].label, e.label, e.to]),
    [["flag", "Yes", 0], ["flag", "No", 2]]);
  assert.doesNotMatch(JSON.stringify(prompts), /unrelatedSetup|privateValue|InternalPrice|handler\.ts|catalog\.ts|sym:|scope:|sourceUnitId/);
});

test("model grep finds a semantic-only alias; unissued node IDs cannot read other nodes", async () => {
  const { prompts, last } = await investigate(snapshot(aliased), "UnmatchedTermxyz",
    ({ results }) => results.length ? read("n999") : grep("computeTotal"));
  assert.deepEqual(prompts[0].evidence, []);
  assert.deepEqual(last.results.map(r => [r.op, r.nodes]), [["grep", [0]]]);
  assert.equal(last.evidence[0].reads![0].as, "plus");
  assert.doesNotMatch(JSON.stringify(prompts), /unrelatedSetup|privateValue|InternalPrice/);
});

test("read/write facts distinguish shadowed bindings and never serialize raw expressions or metadata", async () => {
  const project = snapshot(`class Counter {
    tally: InternalPrice = 0;
    add(delta: InternalPrice) {
      let tally: InternalPrice = delta;
      this.tally += tally;
      return this["privateIndex"] + this.apiKey + tally;
    }
  }`);
  const { prompts, last } = await investigate(project, "How is this.tally changed?", ({ results, evidence }) => {
    if (!results.length) return grep("this.tally");
    return results.length === 1 ? read(evidence[results[0].nodes[0]].readId) : done;
  });
  assert.ok(last.evidence.some(e => e.label.startsWith("return this")));
  const update = last.evidence.find(e => e.label.includes("+="))!;
  const [field] = update.writes!;
  assert.equal(field.name, "tally");
  assert.equal(field.as, "this.tally");
  assert.equal(field.kind, "field");
  assert.ok(update.reads!.some(f => f.id === field.id));
  assert.ok(update.reads!.some(f => f.name === "tally" && f.kind === "local" && f.id !== field.id));
  assert.doesNotMatch(JSON.stringify(prompts), /apiKey|privateIndex|InternalPrice|sym:|scope:|sourceText|private\//);
});

test("a targeted read does not expand other matches in the same workflow", async () => {
  const project = snapshot(`function work() {
    check(); skipEarlier();
    ${"unrelatedSetup(); ".repeat(6)}
    prepareLater(); check(); finish();
  }`);
  const { last } = await investigate(project, "UnmatchedTermxyz", ({ evidence, results }) => {
    if (!results.length) return grep("check(");
    return results.length === 1 ? read(evidence[results[0].nodes[1]].readId) : done;
  });
  assert.deepEqual(last.results[1].nodes.map(i => last.evidence[i].label), ["prepareLater();", "check();", "finish();"]);
  assert.doesNotMatch(JSON.stringify(last), /skipEarlier|unrelatedSetup/);
});

test("an initial edge search on a structural trace works without semantic metadata", async () => {
  const project = snapshot("function launch() { dispatch(); finish(); }");
  const flow = project.flows.find(f => f.kind === "logic")!;
  delete project.semantic;
  project.flows = [];
  project.experiences = [{ id: "run", action: "Run", title: "Run", paths: [],
    trace: { ...flow, kind: "journey", edges: [{ ...flow.edges[1], label: "handover" }] } }];
  const { prompts, last } = await investigate(project, "Explain the handover edge",
    ({ results, evidence }) => results.length ? done : read(evidence[0].flowId));
  assert.deepEqual(prompts[0].evidence.map(e => e.label), ["dispatch();", "finish();"]);
  assert.deepEqual(last.results[0].edges, [{ from: 0, to: 1, label: "handover" }]);
});
