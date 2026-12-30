import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseCli } from "../server/cli.js";
import { graphReader } from "../server/graph.js";
import { createApp } from "../server/index.js";
import { ask } from "../server/story.js";
import { questionScope, type NodeReferences, type Snapshot } from "../shared.js";

const source = "\uFEFF// 🧭 private comment\r\nexport function price(n: number) { if (n >= 2) return 'yes'; return 'no'; }\r\n";
const header = { "X-decodegraph": "1" };

async function fixture(t: TestContext, chat?: typeof fetch) {
  const temp = await fs.mkdtemp(join(tmpdir(), "decodegraph-api-"));
  const root = join(temp, "app");
  const file = join(root, "src", "price.ts");
  const other = join(root, "other.js");
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.mkdir(join(root, "src"), { recursive: true });
  await fs.writeFile(file, source);
  await fs.writeFile(other, "throw Error('never run'); export const other = () => 2;");
  return { temp, root, file, other, ...await serve(t, root, chat) };
}

async function serve(t: TestContext, root: string, chat: typeof fetch = async () => { throw new Error("Offline"); },
  options?: Parameters<typeof createApp>[2]) {
  const app = await createApp(root, chat, options ?? { provider: "ollama" });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const url = `${origin}/api/project`;
  async function read(): Promise<Snapshot> {
    const response = await fetch(url, { headers: header });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json() as Promise<Snapshot>;
  }
  function post(route: string, body: unknown) {
    return fetch(`${origin}/api/${route}`, {
      method: "POST", headers: { ...header, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  return { origin, url, read, post };
}

async function failure(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  const body = await response.json() as { error: string };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(typeof body.error, "string");
}

test("Details follows method calls and field references by identity, including compound updates", async t => {
  const { read, post, file } = await fixture(t);
  await fs.writeFile(file, `class Cart {
    total = 0;
    add(n: number) { this.total += n; }
    twice() { this.add(2); return this.total; }
  }
  class Other { total = 1; read() { return this.total; } }`);
  const { revision, flows } = await read();
  const cart = flows.find(f => f.classDiagram?.name === "Cart")!;
  const add = flows.find(f => f.kind === "logic" && f.name.startsWith("Cart.add"))!;
  const twice = flows.find(f => f.kind === "logic" && f.name.startsWith("Cart.twice"))!;
  const field = cart.steps.find(s => s.label === "total")!;
  const call = twice.steps.find(s => s.opens === add.id)!;
  async function lookup(flowId: string, stepId: string) {
    const response = await post("references", { revision, locations: [{ section: "", flowId, stepId }] });
    assert.equal(response.status, 200);
    return (await response.json() as NodeReferences).groups;
  }
  const [total] = await lookup(cart.id, field.id);
  assert.equal(total.symbolId, field.symbolId);
  assert.deepEqual(total.sites.map(s => [s.line, s.role]), [[2, "declaration"], [3, "both"], [4, "read"]]);
  assert.equal(total.sites[0].location?.stepId, field.id);
  const update = total.sites[1].location!;
  assert.equal(update.flowId, add.id);
  assert.deepEqual((await lookup(add.id, update.stepId!)).find(g => g.name === "total"), total);
  const method = (await lookup(twice.id, call.id)).find(g => g.name === "add")!;
  assert.ok(method.sites.some(s => s.role === "definition" && s.location));
  assert.deepEqual(method.sites.filter(s => s.role.includes("call")).map(s => s.location?.stepId), [call.id]);
  assert.deepEqual((await lookup(add.id, add.steps[0].id)).find(g => g.name === "add"), method);
  const locations = [{ section: "", flowId: cart.id, stepId: "missing" }];
  await failure(await post("references", { revision, locations }), 404);
  await failure(await post("references", { revision, locations: [] }), 400);
  await fs.appendFile(file, "\n// changed");
  await failure(await post("references", { revision, locations }), 409);
});

test("Details resolves class owners, field initializer reads and each call in a nested expression", async t => {
  const { read, post, file } = await fixture(t);
  await fs.writeFile(file, `class Cart {
    base = 1;
    total = this.base;
    save(n: number) { return n; }
    run() { return this.save(this.save(2)); }
  }`);
  const { revision, flows } = await read();
  const cart = flows.find(f => f.classDiagram?.name === "Cart")!;
  const total = cart.steps.find(s => s.label === "total")!;
  const run = flows.find(f => f.kind === "logic" && f.name.startsWith("Cart.run"))!;
  const locations = [{ section: "", flowId: cart.id }, { section: "", flowId: cart.id, stepId: total.id },
    { section: "", flowId: run.id, stepId: run.steps[1].id }];
  const response = await post("references", { revision, locations });
  assert.equal(response.status, 200);
  const { groups } = await response.json() as NodeReferences;
  assert.deepEqual(groups.find(g => g.name === "Cart")?.sites[0].location, locations[0]);
  assert.deepEqual(groups.find(g => g.name === "base")?.sites.find(s => s.role === "read")?.location, locations[1]);
  assert.deepEqual(groups.find(g => g.name === "save")?.sites.filter(s => s.role === "call").map(s => s.location),
    [locations[2], locations[2]]);
});

test("semantic export follows workflow ownership across cache hits without sending a model request", async t => {
  let calls = 0;
  const { read, post, file } = await fixture(t, async () => { calls++; throw new Error("Unexpected request"); });
  const code = "// 🛒\r\nclass Shop { total = 0; get count() {return this.total;} add(n: number) { this.total +=\r\n n; } }";
  await fs.writeFile(file, code);
  const { revision, flows, projectId } = await read();
  const flow = flows.find(f => f.kind === "logic" && f.name.startsWith("Shop.add"))!;
  const request = { revision, flowId: flow.id };
  async function exportIndex(body: object) {
    const response = await post("semantic", body);
    assert.equal(response.status, 200);
    return await response.json() as ReturnType<typeof import("../server/semantics.js").semanticDocument>;
  }
  const doc = await exportIndex(request);
  assert.deepEqual(await exportIndex(request), doc);
  assert.equal(doc.schemaVersion, "1.2");
  assert.equal(doc.project.id, projectId);
  assert.equal(doc.sourceUnits.length, 1);
  assert.equal(doc.sourceUnits[0].contentHash, createHash("sha256").update(code).digest("hex"));
  assert.deepEqual(doc.symbols.map(s => s.name).sort(), ["Shop", "add", "n", "total"]);
  const [workflow] = doc.workflows;
  assert.equal(workflow.ownerSymbolId, doc.symbols.find(s => s.name === "add")!.id);
  assert.equal(workflow.entryNodeId, flow.steps[0].id);
  assert.deepEqual(workflow.exitNodeIds, [flow.steps.at(-1)!.id]);
  assert.ok(workflow.edges.every(e => e.kind === "control"));
  const update = workflow.nodes[1];
  assert.deepEqual(update.source, {
    sourceUnitId: doc.sourceUnits[0].id, start: code.indexOf("this.total +="), end: code.lastIndexOf(";") + 1,
    startLine: 2, endLine: 3,
  });
  assert.doesNotMatch(JSON.stringify(doc), /"(start|end)Column":/);
  assert.equal(update.writes[0].name, "this.total");
  assert.deepEqual(update.reads[0], update.writes[0]);
  assert.equal(update.writes[0].symbolId, doc.symbols.find(s => s.name === "total")!.id);
  const full = await exportIndex({ revision });
  assert.equal(full.sourceUnits.length, 2);
  assert.ok(full.workflows.some(f => f.name.startsWith("Shop.get count") && f.nodes[1].reads[0].name === "this.total"));
  await failure(await post("semantic", { revision, flowId: "missing" }), 404);
  await failure(await post("semantic", { ...request, filename: "other.js" }), 400);
  await fs.writeFile(file, "// inserted\n" + code);
  await failure(await post("semantic", request), 409);
  assert.equal(calls, 0);
});

test("a same-line edit stays inside its method and first-line insertion does not make a new file", async t => {
  const { file, other, read } = await fixture(t);
  const code = "function a(){return 1;} function b(){return 2;}";
  await fs.writeFile(file, code);
  await fs.writeFile(other, "function existing() {}");
  await read();
  await fs.writeFile(file, code.replace("return 2", "return 3"));
  await fs.writeFile(other, "function added() {}\nfunction existing() {}");
  const { sourceChanges } = await read();
  const start = code.indexOf("2");
  assert.deepEqual(sourceChanges?.files.find(([path]) => path === "src/price.ts")?.[1], [[start, start + 1, "modified"]]);
  assert.deepEqual(sourceChanges?.addedFiles, []);
});

test("read-only graph queries resolve nested calls, directed paths and statement-level workflow references", async t => {
  const { file, read, post } = await fixture(t);
  await fs.writeFile(file, "function save(n){return n;} function validate(n){return n;} export function submit(n){return save(validate(n));}");
  const { revision, flows } = await read();
  const submit = flows.find(f => f.kind === "logic" && f.name.startsWith("submit"))!;
  const location = { section: "", flowId: submit.id };
  const query = async (operation: string, input: object) => {
    const response = await post("graph", { revision, operation, input });
    assert.equal(response.status, 200);
    return (await response.json()).hits as import("../shared.js").Hit[];
  };
  const calls = await query("get_callees", location);
  assert.deepEqual(calls.map(h => h.name.split(" ")[0]).sort(), ["save", "validate"]);
  const callers = await query("get_callers", { ...location, flowId: calls[0].flowId });
  assert.equal(callers[0].flowId, submit.id);
  const selected = { ...location, stepId: submit.steps[1].id };
  assert.ok((await query("get_related_workflows", selected)).some(h => h.kind === "journey"));
  assert.equal((await query("get_source_context", selected))[1].relation, "selected");
  const component = flows.find(f => f.kind === "component" && f.edges.length)!;
  const { from, to } = component.edges[0];
  const path = { section: "", flowId: component.id, stepId: from, to };
  assert.equal((await query("get_dependency_path", path)).length, 2);
  assert.deepEqual(await query("get_dependency_path", { ...path, stepId: to, to: from }), []);
  await failure(await post("graph", { revision, operation: "get_source_context", input: { ...selected, path: "/tmp" } }), 400);
  await failure(await post("graph", { revision, operation: "sync", input: {} }), 400);
  await failure(await post("graph", { revision: "0".repeat(64), operation: "get_callees", input: location }), 409);
});

test("show returns a complete diagram; links follows directed calls; edges includes callers and callees", async t => {
  const { read, post, file } = await fixture(t);
  await fs.writeFile(file, "function finish(v){return v;} function prepare(n){return finish(n+1);} export function submit(n){return prepare(n);}");
  const { revision, flows } = await read();
  const query = async (operation: string, input: object) => {
    const response = await post("graph", { revision, operation, input });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { flow } = await query("show", { symbol: "prepare" });
  assert.deepEqual(flow, flows.find(f => f.kind === "logic" && f.name.startsWith("prepare")));
  assert.ok(flow);
  const call = { section: "", flowId: flow.id, stepId: flow.steps[1].id };
  assert.match((await query("show", { symbol: call })).flow.name, /^finish/);
  const { path, edges } = await query("links", { from: "submit", to: "finish" });
  assert.deepEqual(path.map((h: { name: string }) => h.name.split(" ")[0]), ["submit", "submit", "prepare", "prepare", "finish"]);
  assert.equal(edges.length, path.length - 1);
  assert.deepEqual((await query("links", { from: "finish", to: "submit" })).path, []);
  const both = await query("edges", { symbol: "prepare" });
  assert.ok(both.incoming.some((e: { from: { name: string } }) => e.from.name.startsWith("submit")));
  assert.match(both.outgoing[0].to.name, /^finish/);
  const direct = await query("edges", { symbol: call });
  assert.equal(direct.incoming[0].from.stepId, flow.steps[0].id);
  assert.match(direct.outgoing[0].to.name, /^finish/);
  await failure(await post("graph", { revision, operation: "show", input: { symbol: "noSuchMethod" } }), 404);
  await failure(await post("graph", { revision, operation: "edges", input: { symbol: { ...call, path: "/tmp" } } }), 400);
});

function modelResponse(value: object) {
  return Response.json({ message: { content: JSON.stringify(value) } });
}

type Evidence = { index: number; flowId: string; name: string; kind: string; label: string; opens?: string };
type ModelEdge = { from: number; to: number; label: string };
type ModelInput = {
  question: string; history: { question: string; answer: string }[]; previousAnswer?: string;
  evidence: Evidence[];
  results: { op: "grep" | "read"; nodes: number[]; edges: ModelEdge[]; partial: boolean; flowId?: string; query?: string }[];
};
type Answer = import("../shared.js").Answer;
type Story = import("../shared.js").WorkflowStory;
const done = { op: "done", query: "", target: "both", flowId: "" };
const grep = (query: string, target: "nodes" | "edges" | "both" = "both") => ({ op: "grep", query, target, flowId: "" });
const readFlow = (flowId: string) => ({ op: "read", query: "", target: "both", flowId });
const node = (label: string, origins: number[], detail = label) => ({ label, detail, origins });
function synthesis(answer: string, nodes = [node("Check price", [0])], edges: ModelEdge[] = [], citations = [0]) {
  return { answer, uncertain: false, citations, title: "Checkout", flowchart: "", nodes, edges };
}

async function chatFixture(t: TestContext, plan: (data: ModelInput) => object = () => done,
  synthesize: (data: ModelInput) => object = () => synthesis("Check the price.")) {
  const plans: ModelInput[] = [], syntheses: ModelInput[] = [];
  // The provider wrapper converts thrown assertions to transport errors (or an Ask fallback).
  let mockError: unknown;
  t.after(() => assert.ifError(mockError));
  const chat: typeof fetch = async (_, init) => {
    try {
      const { messages, format } = JSON.parse(String(init?.body));
      assert.doesNotMatch(JSON.stringify(messages), /price\.ts|other\.js|private comment|never run/);
      const { remaining, ...data }: ModelInput & { remaining?: number } = JSON.parse(messages.at(-1).content);
      if (remaining !== undefined) assert.equal(remaining, 6 - data.results.length);
      assert.ok(!("workflows" in data || "milestones" in data || "connections" in data || "discovered" in data));
      assert.ok(Array.isArray(data.history) && Array.isArray(data.results));
      assert.ok(data.evidence.length <= 128);
      assert.deepEqual(data.evidence.map(e => e.index), data.evidence.map((_, i) => i));
      for (const e of data.evidence) {
        assert.match(e.flowId, /^f\d+$/);
        if (e.opens !== undefined) assert.match(e.opens, /^f\d+$/);
        assert.ok(e.kind && e.name && e.label);
        assert.ok(!("source" in e || "section" in e || "stepId" in e));
      }
      for (const { op, nodes, edges, partial } of data.results) {
        assert.equal(typeof partial, "boolean");
        assert.ok(op === "grep" || op === "read");
        if (op === "grep") assert.ok(nodes.length <= 12 && edges.length <= 8);
        for (const i of [...nodes, ...edges.flatMap(e => [e.from, e.to])]) {
          assert.ok(Number.isInteger(i));
          assert.equal(data.evidence[i]?.index, i);
        }
      }
      if (format.properties.op) {
        plans.push(data);
        return modelResponse(plan(data));
      }
      assert.deepEqual(Object.keys(format.properties).sort(),
        ["answer", "citations", "edges", "flowchart", "nodes", "title", "uncertain"]);
      syntheses.push(data);
      return modelResponse(synthesize(data));
    } catch (error) {
      mockError ??= error;
      throw error;
    }
  };
  return { ...await fixture(t, chat), chat, plans, syntheses };
}

const logic = (flows: Snapshot["flows"], name: string) => flows.find(f => f.kind === "logic" && f.name.startsWith(name))!;
const location = (flow: Snapshot["flows"][number]) => ({ section: "", flowId: flow.id });

test("Ask greps a call, reads only its implementation and links grouped steps back to both sources", async t => {
  const { read, post, file, plans, syntheses } = await chatFixture(t, ({ evidence, results }) => {
    if (!results.length) return grep("return save(", "nodes");
    if (results.length === 1) return readFlow(evidence[results[0].nodes[0]].opens!);
    return done;
  }, ({ results: [match, implementation] }) => {
    const [entry, increment] = implementation.nodes;
    return synthesis("save adds one.", [
      node("Submit the value", [match.nodes[0], entry], "Pass n to save."),
      node("Add one", [increment]),
    ], [{ from: 0, to: 1, label: "next" }], [increment, match.nodes[0]]);
  });
  await fs.writeFile(file, "function save(n){return n+1;}\nexport function submit(n){return save(n);}");
  const { revision, flows } = await read();
  const submit = logic(flows, "submit"), save = logic(flows, "save");
  const prompt = "How does this workflow work?";
  const result: Answer = await (await post("ask", {
    revision, prompt, context: [location(submit)], history: [],
  })).json();
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[0].results, []);
  assert.deepEqual(plans[0].evidence.map(e => [e.flowId, e.label]), [["f0", "submit"]]);
  const [match] = plans[1].results;
  assert.equal(match.op, "grep");
  assert.equal(match.query, "return save(");
  assert.deepEqual(match.edges, []);
  assert.equal(match.nodes.length, 1);
  const call = plans[1].evidence[match.nodes[0]];
  assert.equal(call.flowId, "f0");
  assert.equal(call.label, "return save(n);");
  assert.equal(call.opens, "f1");
  assert.doesNotMatch(JSON.stringify(plans[1]), /n\+1/);
  assert.deepEqual(syntheses, [plans[2]]);
  const { results, evidence } = syntheses[0];
  assert.deepEqual(results.map(r => r.op), ["grep", "read"]);
  assert.deepEqual(evidence.slice(0, plans[1].evidence.length), plans[1].evidence);
  const implementation = results[1];
  assert.equal(implementation.flowId, call.opens);
  assert.equal(implementation.partial, false);
  assert.deepEqual(implementation.nodes.map(i => [evidence[i].flowId, evidence[i].label]),
    [[call.opens, "save"], [call.opens, "return n+1;"]]);
  assert.deepEqual(implementation.edges.map(e => [e.from, e.to]), [implementation.nodes]);
  assert.equal(result.answer, "save adds one.");
  assert.equal(result.fallback, undefined);
  assert.deepEqual(result.hits.map(h => h.label), ["return n+1;", "return save(n);"]);
  const { story } = result;
  assert.ok(story);
  assert.equal(story.summary, result.answer);
  assert.equal(story.diagram.name, "Checkout");
  assert.deepEqual(story.diagram.steps.map(s => [s.id, s.label]), [["s0", "Submit the value"], ["s1", "Add one"]]);
  assert.deepEqual(story.diagram.edges.map(e => [e.from, e.to, e.label]), [["s0", "s1", "next"]]);
  assert.equal(story.references.s0.detail, "Pass n to save.");
  assert.deepEqual(story.references.s0.origins.map(h => [h.flowId, h.stepId, h.source]),
    [[submit.id, submit.steps[1].id, submit.steps[1].source], [save.id, save.steps[0].id, save.steps[0].source]]);
  assert.deepEqual(story.references.s1.origins, [result.hits[0]]);
  assert.deepEqual(story.diagram.steps[1].source, save.steps[1].source);
});

test("Ask checks provider, revision and selection before planning; edge grep is literal and resolves both endpoints", async t => {
  const { read, post, plans, syntheses } = await chatFixture(t, ({ results }) =>
    [grep("Y.s", "edges"), grep("Yes", "edges"), done][results.length],
  ({ results: [, yes] }) => synthesis("Check the price.", [node("Check the quantity", [yes.edges[0].from])], [], [yes.edges[0].from]));
  const { revision, flows } = await read();
  const input = { revision, prompt: "How is price chosen?", context: [], history: [] };
  await failure(await post("ask", { ...input, allowOnline: true }), 409);
  await failure(await post("ask", { ...input, revision: "0".repeat(64) }), 409);
  await failure(await post("ask", { ...input, prompt: "Explain this workflow", context: [{ section: "", flowId: "missing" }] }), 404);
  assert.equal(plans.length + syntheses.length, 0);
  const result = await (await post("ask", input)).json();
  assert.equal(plans.length, 3);
  assert.equal(syntheses.length, 1);
  const { results: [miss, yes], evidence } = syntheses[0];
  assert.equal(miss.query, "Y.s");
  assert.deepEqual([miss.nodes, miss.edges], [[], []]);
  assert.equal(yes.query, "Yes");
  assert.deepEqual(yes.nodes, []);
  assert.deepEqual(yes.edges.map(e => e.label), ["Yes"]);
  const { from, to } = yes.edges[0];
  assert.equal(evidence[from].flowId, evidence[to].flowId);
  const price = logic(flows, "price");
  assert.deepEqual([evidence[from].label, evidence[to].label], price.steps.slice(1, 3).map(s => s.label));
  assert.deepEqual(result.hits[0].source, price.steps[1].source);
  assert.equal(result.answer, "Check the price.");
});

test("an empty search can recover a late match, then read a section by source location", async t => {
  const loaded: string[] = [];
  const { read, chat, plans, syntheses } = await chatFixture(t, ({ evidence, results }) => {
    if (!results.length) return grep("tailMarker", "nodes");
    if (results.length === 1) {
      assert.deepEqual(loaded, [""]);
      return readFlow(evidence[0].opens!);
    }
    return done;
  }, ({ results }) => synthesis("Check the price.", [node("Check", [0, results[1].nodes[0]])]));
  const snapshot = await read();
  const price = logic(snapshot.flows, "price");
  const trigger = { ...price.steps[0], label: `${"a".repeat(400)}tailMarker`, section: "checkout", opens: undefined };
  const reader = graphReader(async section => {
    loaded.push(section);
    return { ...snapshot, section, experiences: [], flows: section ? [price] : [
      { id: "command:reserve", name: "Reserve", kind: "journey", steps: [trigger], edges: [] },
    ] };
  });
  const result = await ask(reader, { provider: "ollama", model: "test", fetch: chat },
    { prompt: "UnmatchedTermxyz", context: [], history: [], allowOnline: false });
  assert.deepEqual(plans[0].evidence, []);
  assert.match(syntheses[0].evidence[0].label, /tailMarker/);
  assert.deepEqual(loaded, ["", "checkout"]);
  assert.deepEqual(result.story?.references.s0.origins.map(h => h.section), ["", "checkout"]);
});

test("parallel outcomes keep both polarities and model-only edge descriptions are inferred", async t => {
  const { read, post, file } = await chatFixture(t, ({ results }) => results.length ? done : readFlow("f0"),
    ({ results: [flow] }) => {
      const [, check, outcome] = flow.nodes;
      return synthesis("Both paths return one.", [
        node("Inspect input", [check]), node("Check x", [check]), node("Return one", [outcome]),
      ], [{ from: 0, to: 1, label: "model interpretation" }, { from: 1, to: 2, label: "Yes" },
        { from: 1, to: 2, label: "No" }]);
    });
  await fs.writeFile(file, "function testBoth(x){ if(x){} return 1; }");
  const { revision, flows } = await read();
  const result: Answer = await (await post("ask", { revision, prompt: "Explain this workflow",
    context: [location(logic(flows, "testBoth"))], history: [] })).json();
  assert.deepEqual(result.story?.diagram.steps.slice(0, 2).map(s => [s.kind, s.label]),
    [["action", "Inspect input"], ["decision", "x"]]);
  assert.deepEqual(result.story?.diagram.edges.map(e => e.label), ["Inferred: model interpretation", "Yes", "No"]);
  assert.equal(result.uncertain, true);
});

test("duplicate lookups stop immediately and even distinct requests stop at six", async t => {
  const queries = ["price", "Yes", "No", "next", "return", "n >= 2"];
  const { read, post, plans, syntheses } = await chatFixture(t, ({ question, results }) =>
    question === "price" ? grep("price") : grep(queries[results.length] ?? "seventh"));
  const { revision } = await read();
  for (const prompt of ["price", "How is price decided?"]) {
    const result = await (await post("ask", { revision, prompt, context: [], history: [] })).json();
    assert.ok(result.story);
  }
  assert.deepEqual(plans.map(p => p.results.length), [0, 1, 0, 1, 2, 3, 4, 5]);
  assert.deepEqual(syntheses.map(s => s.results.map(r => r.query)), [["price"], queries]);
});

test("a broad literal grep is capped and its discovered flow alias is unreadable in a fresh request", async t => {
  let previousAlias: string | undefined;
  const { read, post, other, plans, syntheses } = await chatFixture(t, ({ results }) => {
    if (previousAlias) return readFlow(previousAlias);
    return results.length ? done : grep("checkpoint(", "nodes");
  });
  await fs.writeFile(other, `function audit(){ ${"checkpoint(); ".repeat(20)} }`);
  const { revision, flows } = await read();
  const input = { revision, prompt: "Explain this workflow", context: [location(logic(flows, "price"))], history: [] };
  const first = await (await post("ask", input)).json();
  const { evidence, results: [matches] } = syntheses[0];
  assert.equal(matches.partial, true);
  assert.equal(first.story.partial, true);
  assert.equal(new Set(matches.nodes).size, 12);
  previousAlias = evidence[matches.nodes[0]].flowId;
  assert.notEqual(previousAlias, evidence[0].flowId);
  assert.ok(matches.nodes.every(i => evidence[i].flowId === previousAlias && evidence[i].label === "checkpoint();"));
  const second = await (await post("ask", input)).json();
  assert.ok(second.story);
  assert.equal(plans.length, 3);
  assert.deepEqual(syntheses[1].results, []);
  assert.deepEqual(syntheses[1].evidence, plans[0].evidence);
  assert.doesNotMatch(JSON.stringify(second), /checkpoint|audit/);
});

test("every question carries the conversation, while only screen and follow-up questions keep the selection", async t => {
  const { read, post, other, plans, syntheses } = await chatFixture(t);
  await fs.writeFile(other, "export function workflowWork(){ return 1; }");
  const { revision, flows } = await read();
  const price = logic(flows, "price");
  const context = [location(price)];
  const history = [{ question: "Older topic", answer: "Unrelated." }, { question: "What is price?", answer: "A quantity check." }];
  const ask = async (prompt: string) => (await (await post("ask", { revision, context, prompt, history })).json()).hits[0];
  assert.equal((await ask("How does this workflow work?")).flowId, price.id);
  assert.equal((await ask("Who calls it?")).flowId, price.id);
  assert.equal((await ask("How does workflowWork work?")).source.file, "other.js");
  assert.deepEqual(plans.map(p => p.history), [history, history, history]);
  assert.deepEqual(syntheses, plans);
  assert.doesNotMatch(JSON.stringify(plans.slice(0, 2)), /workflowWork/);
  assert.doesNotMatch(JSON.stringify(plans[2].evidence), /price/);
  // Only the latest turns that fit the window are sent on.
  const long = Array.from({ length: 10 }, (_, i) => ({ question: `${i}`.repeat(1000), answer: "a".repeat(1600) }));
  assert.equal((await post("ask", { revision, context, prompt: "How does price work?", history: long })).status, 200);
  assert.deepEqual(plans[3].history, long.slice(-3));
});

test("unknown citations, node origins and generated edge endpoints fail closed in both routes", async t => {
  let invalid: object = {};
  const { read, post, plans, syntheses } = await chatFixture(t, () => done, () => ({
    ...synthesis("An ungrounded answer"), ...invalid,
  }));
  const { revision, flows } = await read();
  const context = [location(logic(flows, "price"))];
  for (invalid of [{ citations: [999] }, { nodes: [node("Fake", [0, 999])] }, { flowchart: "f999" }]) {
    const response = await post("ask", { revision, prompt: "Explain this workflow", context, history: [] });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.fallback, true);
    assert.equal(result.uncertain, true);
    assert.equal(result.story, undefined);
    assert.equal(result.hits[0].flowId, context[0].flowId);
    assert.doesNotMatch(result.answer, /ungrounded/);
    await failure(await post("story", { revision, question: "Explain this workflow", answer: "Pricing.", citations: context }), 502);
  }
  assert.equal(plans.length, 6);
  assert.equal(syntheses.length, 6);
  invalid = { edges: [{ from: 0, to: 1, label: "Missing" }] };
  const skipped: Answer = await (await post("ask", { revision, prompt: "Explain this workflow", context, history: [] })).json();
  assert.equal(skipped.fallback, undefined);
  assert.equal(skipped.uncertain, true);
  assert.deepEqual(skipped.story?.diagram.edges, []);
});

test("new questions ignore the canvas; story replay uses only citations, no history, and never caches diagrams", async t => {
  const { read, post, other, root, chat, plans, syntheses } = await chatFixture(t);
  await fs.writeFile(other, "export function unrelatedReport(){ return 1; }");
  const { revision, flows } = await read();
  const context = [location(logic(flows, "unrelatedReport"))];
  const prompt = "How does price calculate its result?";
  const ask = { revision, prompt, context, history: [{ question: "previous topic", answer: "unrelatedReport" }] };
  const writes = t.mock.method(fs, "rename");
  const result: Answer = await (await post("ask", ask)).json();
  assert.equal(result.fallback, undefined);
  assert.ok(result.story);
  const { section, flowId, stepId } = result.hits[0];
  assert.equal(result.hits[0].source.file, "src/price.ts");
  const input = { revision, question: prompt, answer: result.answer, citations: [{ section, flowId, stepId }], context };
  const canvas: Story = await (await post("story", input)).json();
  assert.deepEqual([...new Set(Object.values(canvas.references).flatMap(r => r.origins.map(h => h.flowId)))], [flowId]);
  const again: Answer = await (await post("ask", ask)).json();
  assert.ok(again.story);
  assert.equal(writes.mock.callCount(), 0);
  const restarted = await serve(t, root, chat);
  const replay: Story = await (await restarted.post("story", input)).json();
  const ids = [result.story, canvas, again.story, replay].map(s => s.diagram.id);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(replay.references, canvas.references);
  assert.deepEqual(plans.map(p => p.previousAnswer), [undefined, result.answer, undefined, result.answer]);
  assert.deepEqual(syntheses, plans);
  assert.deepEqual(plans.map(p => p.history), [ask.history, [], ask.history, []]);
  assert.doesNotMatch(JSON.stringify(plans.map(p => p.evidence)), /unrelatedReport/);
  assert.ok(plans.every(p => !p.results.length));
  assert.deepEqual(plans[1].evidence.map(e => e.label), [result.hits[0].label]);
  assert.deepEqual((await read()).flows, flows);
});

test("chat separates screen references, conversational follow-ups and named searches", () => {
  for (const prompt of ["Explain the selected node", "What happens next here?", "How do these workflows connect?",
    "What does this return?", "Which workflows use this step?", "What could stop this action?"]) assert.equal(questionScope(prompt), "active");
  assert.equal(questionScope("Who calls it?"), "followUp");
  assert.equal(questionScope("Show its callers"), "followUp");
  assert.equal(questionScope("Explain Base View placement"), "search");
  assert.equal(questionScope("How does price calculate its total?"), "search");
  assert.equal(questionScope("Find pricing in this project"), "search");
});

test("Show on canvas reads both cited aliases and preserves the model's source-linked Yes/No branches", async t => {
  const question = "How does this workflow work?", answer = "Submitting a quantity triggers pricing.";
  const { file, read, post, plans, syntheses } = await chatFixture(t, ({ evidence, results }) =>
    results.length < 2 ? readFlow(evidence[results.length].flowId) : done,
  ({ evidence, results: [caller, pricing] }) => {
    const [entry, check, yes, no] = pricing.nodes;
    assert.equal(evidence[caller.nodes[2]].opens, pricing.flowId);
    assert.deepEqual(pricing.edges.filter(e => e.from === check), [
      { from: check, to: yes, label: "Yes" }, { from: check, to: no, label: "No" },
    ]);
    return synthesis("The count must be at least two.", [
      node("Send quantity to pricing", [caller.nodes[2], entry]), node("At least two?", [check]),
      node("Accept", [yes]), node("Decline", [no]),
    ], [{ from: 0, to: 1, label: "next" }, { from: 1, to: 2, label: "Yes" }, { from: 1, to: 3, label: "No" },
      // The model incorrectly continued after a return; the read rules this out.
      { from: 2, to: 3, label: "next" }],
    [check, caller.nodes[2]]);
  });
  await fs.writeFile(file, source + "export function submit(n:number) { const count = n; return price(count); }");
  const { revision, flows } = await read();
  const caller = logic(flows, "submit"), target = logic(flows, "price");
  const context = [caller, target].map(location);
  const input = { revision, question, answer, citations: [{ ...context[0], stepId: caller.steps[0].id }, context[1]] };
  await failure(await post("story", { ...input, allowOnline: true }), 409);
  await failure(await post("story", { ...input, revision: "0".repeat(64) }), 409);
  await failure(await post("story", { ...input, citations: [{ ...context[0], stepId: "missing" }] }), 404);
  assert.equal(plans.length + syntheses.length, 0);
  const result: Story = await (await post("story", input)).json();
  assert.deepEqual(plans[0].evidence.map(e => e.label), ["submit", "price"]);
  assert.deepEqual(plans.map(p => p.results.length), [0, 1, 2]);
  assert.ok([...plans, ...syntheses].every(p => p.question === question && p.previousAnswer === answer));
  assert.deepEqual(syntheses, [plans[2]]);
  assert.deepEqual(syntheses[0].results.map(r => [r.op, r.flowId, r.nodes.length]), [["read", "f0", 3], ["read", "f1", 4]]);
  assert.equal(result.partial, false);
  assert.deepEqual(result.references.s0.origins.map(h => h.flowId), [caller.id, target.id]);
  assert.equal(result.references.s0.origins[0].stepId, caller.steps.find(s => s.opens === target.id)!.id);
  assert.deepEqual(result.diagram.steps.map(s => s.label), ["Send quantity to pricing", "n >= 2", "Accept", "Decline"]);
  assert.equal(result.references.s1.detail, "At least two?");
  assert.deepEqual(result.diagram.edges.map(e => [e.from, e.to, e.label]),
    [["s0", "s1", "next"], ["s1", "s2", "Yes"], ["s1", "s3", "No"]]);
  assert.deepEqual(["s1", "s2", "s3"].map(id => result.references[id].origins[0].stepId), target.steps.slice(1).map(s => s.id));
  const updated = answer + " More detail.";
  assert.equal((await post("story", { ...input, answer: updated })).status, 200);
  assert.equal(syntheses[1].previousAnswer, updated);
});

test("unrelated matches are linked in narrative order and every unindexed link is marked inferred", async t => {
  let edges: ModelEdge[] = [];
  const { read, post } = await chatFixture(t, () => done, () =>
    synthesis("No connection found.", [node("Price", [0]), node("Other", [1])], edges, [0, 1]));
  const { revision, flows } = await read();
  const citations = ["price", "other"].map(name => location(logic(flows, name)));
  const input = { revision, question: "Related?", answer: "Unclear.", citations };
  for (const [proposed, label] of [[[], "Inferred: next"], [[{ from: 1, to: 0, label: "`calls`" }], "Inferred: calls"]] as const) {
    edges = [...proposed];
    const result: Story = await (await post("story", input)).json();
    assert.equal(result.diagram.edges.length, 1);
    assert.equal(result.diagram.edges[0].label, label);
  }
});

test("Ask opens the indexed flowchart that answers on its own; a replayed answer always builds one", async t => {
  const { read, post } = await chatFixture(t, () => done,
    ({ evidence }) => ({ ...synthesis("`price` returns yes or no."), flowchart: evidence[0].flowId }));
  const { revision, flows } = await read();
  const context = [location(logic(flows, "price"))];
  const question = "Explain this workflow";
  const result: Answer = await (await post("ask", { revision, prompt: question, context, history: [] })).json();
  assert.deepEqual(result.flow, context[0]);
  assert.equal(result.story, undefined);
  assert.equal(result.fallback, undefined);
  await failure(await post("story", { revision, question, answer: result.answer, citations: context }), 502);
});

test("steps the model leaves apart are joined by indexed calls, with plain-text labels", async t => {
  const { read, post, file } = await chatFixture(t, ({ evidence, results }) => {
    if (!results.length) return readFlow(evidence[0].flowId);
    if (results.length === 1) return readFlow(evidence[results[0].nodes[1]].opens!);
    return done;
  }, ({ results: [submit, save] }) => synthesis("Submit saves.",
    [node("**Call** `save`", [submit.nodes[1]]), node("Save", [save.nodes[0]])], [], [save.nodes[0]]));
  await fs.writeFile(file, "function save(n){return n;} export function submit(n){return save(n);}");
  const { revision, flows } = await read();
  const context = [location(logic(flows, "submit"))];
  const result: Answer = await (await post("ask", { revision, prompt: "Explain this workflow", context, history: [] })).json();
  assert.equal(result.story?.diagram.steps[0].label, "Call save");
  assert.deepEqual(result.story?.diagram.edges.map(e => [e.from, e.to, e.label]), [["s0", "s1", "calls"]]);
  assert.equal(result.uncertain, false);
});

test("without citations the planner reads context and an intermediate method; placeholders resolve to source names", async t => {
  const { read, post, file, plans, syntheses } = await chatFixture(t, ({ evidence, results }) => {
    if (!results.length) return readFlow(evidence[0].flowId);
    if (results.length === 1) return readFlow(evidence[results[0].nodes[1]].opens!);
    return done;
  }, ({ evidence, results: [submit, normalize] }) => {
    assert.equal(evidence[normalize.nodes[1]].opens, evidence[1].flowId);
    return { ...synthesis("Save [file]", [
      node("Pass n to normalize", [submit.nodes[1], normalize.nodes[0]], "Normalize in <File>."),
      node("Save the result in [file]", [normalize.nodes[1], 1], "Pass n+1 to save."),
    ], [{ from: 0, to: 1, label: "next" }], [submit.nodes[1], normalize.nodes[1], 1]), title: "Check <File>" };
  });
  await fs.writeFile(file, "function save(n){return n;} function normalize(n){return save(n+1);} export function submit(n){return normalize(n);}");
  const { revision, flows } = await read();
  const context = ["submit", "save"].map(name => location(logic(flows, name)));
  const input = { revision, question: "How are they linked?", answer: "Submit delegates.", context, citations: [] };
  const result: Story = await (await post("story", input)).json();
  assert.deepEqual(plans[0].evidence.map(e => e.label), ["submit", "save"]);
  assert.deepEqual(syntheses[0].results.map(r => r.op), ["read", "read"]);
  assert.doesNotMatch(JSON.stringify(result), /<file>|\[file\]/i);
  assert.equal(result.diagram.name, "Check price");
  assert.equal(result.summary, "Save price");
  assert.equal(result.references.s0.detail, "Normalize in price.");
  assert.equal(result.diagram.steps[1].label, "Save the result in price");
  const intermediate = logic(flows, "normalize");
  assert.deepEqual(["s0", "s1"].map(id => result.references[id].origins.map(h => h.flowId)),
    [[context[0].flowId, intermediate.id], [intermediate.id, context[1].flowId]]);
});

test("edge grep discovers a shared caller without inventing a direct call between the two targets", async t => {
  const { read, post, file, plans } = await chatFixture(t, ({ results }) => results.length ? done : grep("inferred call", "edges"),
    ({ evidence, results: [calls] }) => {
      assert.deepEqual(calls.edges.map(e => e.label), ["inferred call", "inferred call"]);
      const sites = [0, 1].map(i => calls.edges.find(e => e.to === i)!.from);
      assert.equal(evidence[sites[0]].flowId, evidence[sites[1]].flowId);
      return synthesis("Publish runs both.", [node("Publish", sites), node("Lay out", [0]), node("Report", [1])],
        [{ from: 0, to: 1, label: "layout" }, { from: 0, to: 2, label: "report" }], [0, 1]);
    });
  await fs.writeFile(file, "function layout(n){return n;} function report(n){return n;} export function publish(n){ layout(n); return report(n); }");
  const { revision, flows } = await read();
  const citations = ["layout", "report"].map(name => location(logic(flows, name)));
  const result: Story = await (await post("story", {
    revision, question: "How do they relate?", answer: "Publish runs both.", citations,
  })).json();
  assert.deepEqual(plans[0].evidence.map(e => e.label), ["layout", "report"]);
  assert.deepEqual(result.diagram.edges.map(e => [e.from, e.to]), [["s0", "s1"], ["s0", "s2"]]);
  assert.deepEqual(result.references.s0.origins.map(h => h.stepId), logic(flows, "publish").steps.slice(1).map(s => s.id));
  assert.deepEqual(["s1", "s2"].map(id => result.references[id].origins[0].flowId), citations.map(c => c.flowId));
});

test("a bounded read of a long caller keeps all eight cited workflows and their grepped call sites", async t => {
  const names = [..."abcdefgh"].map(c => `task${c.toUpperCase()}`);
  const { read, post, file, plans, syntheses } = await chatFixture(t, ({ evidence, results }) => {
    if (!results.length) return grep("inferred call", "edges");
    if (results.length === 1) return readFlow(evidence[results[0].edges[0].from].flowId);
    return done;
  }, ({ results: [calls, caller] }) => {
    const tasks = names.map((name, i) => node(name, [calls.edges.find(e => e.to === i)!.from, i]));
    return synthesis("Every task.", [node("Run all", [caller.nodes[0]]), ...tasks],
      names.map((label, i) => ({ from: 0, to: i + 1, label })), names.map((_, i) => i));
  });
  const filler = "n = n + 1; ".repeat(24);
  await fs.writeFile(file, names.map(n => `function ${n}(n){return n;}`).join(" ") +
    ` export function runAll(n){ ${names.map(n => `${n}(n); ${filler}`).join(" ")} return n; }`);
  const { revision, flows } = await read();
  const citations = names.map(name => location(logic(flows, name)));
  const response = await post("story", { revision, question: "What runs?", answer: "Every task.", citations });
  assert.equal(response.status, 200);
  const result: Story = await response.json();
  const caller = logic(flows, "runAll");
  assert.deepEqual(plans[0].evidence.map(e => e.label), names);
  const [matches, bounded] = syntheses[0].results;
  assert.equal(matches.edges.length, 8);
  assert.equal(bounded.partial, true);
  assert.equal(bounded.nodes.length, 48);
  assert.ok(matches.edges.every(e => bounded.nodes.includes(e.from)));
  assert.deepEqual(bounded.edges.slice(0, 2).map(e => [e.from, e.to]),
    [[bounded.nodes[0], matches.edges[0].from], [matches.edges[0].from, bounded.nodes[2]]]);
  assert.ok(bounded.edges.every(e => bounded.nodes.includes(e.from) && bounded.nodes.includes(e.to)));
  assert.equal(result.partial, true);
  assert.deepEqual(result.diagram.steps.map(s => s.label), ["Run all", ...names]);
  assert.deepEqual(result.diagram.edges.map(e => [e.from, e.to]), names.map((_, i) => ["s0", `s${i + 1}`]));
  for (const [i, { flowId }] of citations.entries()) {
    const [site, target] = result.references[`s${i + 1}`].origins;
    assert.equal(site.flowId, caller.id);
    assert.equal(site.stepId, caller.steps.find(s => s.opens === flowId)!.id);
    assert.equal(target.flowId, flowId);
  }
});

test("plural filler words don't pull unrelated traces into a named question", async t => {
  const { read, post, file, syntheses } = await chatFixture(t);
  await fs.writeFile(file, "export function checkoutTotal(n){return n;} function send(n){return n;} export function connectSocket(n){return send(n);}");
  const { revision, flows } = await read();
  assert.ok(flows.some(f => f.kind === "journey" && f.name.includes("connectSocket")));
  const result = await (await post("ask", { revision, prompt: "How do checkout flows connect?", context: [], history: [] })).json();
  assert.ok(result.story);
  const [{ evidence }] = syntheses;
  assert.match(evidence[0].name, /checkoutTotal/);
  assert.doesNotMatch(JSON.stringify(evidence), /connectSocket/);
});

test("Ask gathers evidence for every feature in the question, matching plurals", async t => {
  const { read, post, file, plans } = await chatFixture(t, () => done, ({ evidence }) =>
    synthesis("They differ.", evidence.map(e => node(e.name, [e.index])), [], evidence.map(e => e.index)));
  await fs.writeFile(file, "export function createPartsList(n){return n;} export function placeBalloon(n){return n;}");
  const { revision } = await read();
  const prompt = "How does the parts list connect to balloons?";
  const result = await (await post("ask", { revision, prompt, context: [], history: [] })).json();
  const symbols = plans[0].evidence.map(e => e.name);
  assert.match(symbols.join(" "), /createPartsList/);
  assert.match(symbols.join(" "), /placeBalloon/);
  assert.deepEqual(result.story.diagram.steps.map((s: { label: string }) => s.label), symbols);
  assert.equal(result.story.diagram.edges.length, symbols.length - 1);
});

test("canvas keeps both call sites when different branches invoke the same workflow", async t => {
  const { read, post, file, plans } = await chatFixture(t,
    ({ evidence, results }) => results.length ? done : readFlow(evidence[0].flowId),
    ({ evidence, results: [caller] }) => {
      const [, check, yes, no] = caller.nodes;
      assert.equal(no, 0);
      assert.equal(evidence[yes].opens, evidence[1].flowId);
      assert.equal(evidence[no].opens, evidence[1].flowId);
      return synthesis("Both branches.", [
        node("Positive quantity?", [check]), node("Price that quantity", [yes, 1]), node("Price one", [no, 1]),
      ], [{ from: 0, to: 1, label: "Yes" }, { from: 0, to: 2, label: "No" }], [yes, no]);
    });
  await fs.writeFile(file, source + "export function checkout(n:number){ if(n > 0) return price(n); return price(1); }");
  const { revision, flows } = await read();
  const caller = logic(flows, "checkout"), callee = logic(flows, "price");
  const calls = caller.steps.filter(s => s.opens === callee.id);
  assert.equal(calls.length, 2);
  const result: Story = await (await post("story", {
    revision, question: "When do we price?", answer: "Both branches.",
    citations: [{ ...location(caller), stepId: calls[1].id }, location(callee)],
  })).json();
  assert.deepEqual(plans[0].evidence.map(e => e.label), [calls[1].label, callee.steps[0].label]);
  assert.deepEqual(["s1", "s2"].map(id => result.references[id].origins.map(h => h.stepId)),
    calls.map(s => [s.id, callee.steps[0].id]));
  assert.deepEqual(result.diagram.edges.map(e => [e.from, e.to, e.label]), [["s0", "s1", "Yes"], ["s0", "s2", "No"]]);
});

test("canvas keeps source aliases local to the workflow when a trace shares component steps", async t => {
  const { read, post, file, plans } = await chatFixture(t, ({ evidence, results }) =>
    results.length < 2 ? readFlow(evidence[results.length].flowId) : done,
  ({ evidence, results: [trace, component] }) => {
    assert.notEqual(trace.flowId, component.flowId);
    assert.ok(trace.nodes.every(i => evidence[i].flowId === trace.flowId));
    assert.ok(component.nodes.every(i => evidence[i].flowId === component.flowId));
    const [a] = trace.edges, [b] = component.edges;
    assert.deepEqual([a.from, b.from], [0, 1]);
    assert.notEqual(a.to, b.to);
    return synthesis("Checkout calls price.", [
      node("Checkout", [a.from, b.from]), node("Calculate the price", [a.to, b.to]),
    ], [{ from: 0, to: 1, label: "calls" }], [0, 1]);
  });
  await fs.writeFile(file, source + "export function checkout(n:number){ return price(n); }");
  const { revision, flows } = await read();
  const trace = flows.find(f => f.kind === "journey" && f.name.includes("checkout"))!;
  const component = flows.find(f => f.kind === "component" && f.steps.some(s => s.label.includes("checkout")))!;
  const context = [trace, component].map(f => ({ ...location(f), stepId: trace.steps[0].id }));
  const result: Story = await (await post("story", {
    revision, context, question: "Show pricing", answer: "Checkout calls price.", citations: [],
  })).json();
  const [a, b] = plans[0].evidence;
  assert.notEqual(a.flowId, b.flowId);
  assert.ok(a.opens);
  assert.equal(a.opens, b.opens);
  assert.deepEqual(result.diagram.edges.map(e => [e.from, e.to]), [["s0", "s1"]]);
  for (const [i, step] of trace.steps.entries()) {
    assert.deepEqual(result.references[`s${i}`].origins.map(h => [h.flowId, h.stepId, h.source]),
      context.map(c => [c.flowId, step.id, step.source]));
  }
});

test("CLI resolves directories, accepts options on either side and rejects invalid arguments", () => {
  assert.deepEqual(parseCli([]), {
    directory: resolve(import.meta.dirname, "../example"), port: 3849, watch: false, buildDir: undefined,
  });
  const directory = resolve("../my repo"), buildDir = resolve("build");
  const expected = { directory, buildDir, watch: true, port: 3850 };
  assert.deepEqual(parseCli(["--watch", "../my repo", "--port", "3850", "--build-dir", "build"]), expected);
  assert.deepEqual(parseCli(["--build-dir", buildDir, "--port", "3850", directory, "--watch"]), expected);
  assert.deepEqual(parseCli(["run", directory]), parseCli([directory]));
  assert.deepEqual(parseCli(["run", directory, "--port", "3850", "--watch", "--build-dir", buildDir]), expected);
  assert.deepEqual(parseCli(["watch", directory, "--port", "3850", "--build-dir", buildDir]), expected);
  assert.deepEqual(parseCli([directory, "--provider", "ollama"]),
    { ...parseCli([directory]), provider: "ollama", model: "qwen3-coder:30b" });
  assert.deepEqual(parseCli([directory, "--model", "org/local:7b"]),
    { ...parseCli([directory]), provider: "ollama", model: "org/local:7b" });
  assert.deepEqual(parseCli([directory, "--provider", "ollama", "--model", "org/local:7b"]),
    { ...parseCli([directory]), provider: "ollama", model: "org/local:7b" });
  assert.deepEqual(parseCli(["--provider", "openai", "--model", "gpt-4.1-mini", directory]),
    { ...parseCli([directory]), provider: "openai", model: "gpt-4.1-mini" });
  for (const args of [["a", "b"], [""], ["\0"], ["--run"], ["--build-dir"], ["--build-dir", "--watch"],
    ["--provider", "other"], ["--provider", "openai"], ["--provider", "ollama", "--provider", "openai"],
    ["--model", "a", "--model", "b"], ["--model", ""], ["--model", "bad\nname"], ["--model", "x".repeat(257)],
    ["--model", "https://example.org"], ["--base-url", "https://example.org"], ["--api-key", "not-allowed"],
    ["--port", "1", "--port", "2"], ["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "3.5"]]) {
    assert.throws(() => parseCli(args));
  }
});

test("without a configured model, no provider is reported and model routes are not served", async t => {
  const { root } = await fixture(t);
  const { read, post } = await serve(t, root, undefined, {});
  const snapshot = await read();
  assert.equal(snapshot.explanationProvider, undefined);
  for (const route of ["ask", "story"]) await failure(await post(route, { revision: snapshot.revision }), 404);
  assert.equal((await post("section", { revision: snapshot.revision, section: "" })).status, 200);
});

test("requires loopback Host, custom header, same-origin JSON POST and no browser-selected root", async t => {
  const { url, origin, post } = await fixture(t);
  await failure(await fetch(url), 403);
  await failure(await fetch(url, { headers: { ...header, Origin: "https://example.org" } }), 403);
  await failure(await fetch(`${url}?root=/`, { headers: header }), 400);
  const badHost = get(url, { headers: { ...header, Host: "example.org" } });
  const [response] = await once(badHost, "response");
  response.resume();
  assert.equal(response.statusCode, 403);
  const sync = `${origin}/api/sync`;
  const headers = { ...header, "Content-Type": "application/json" };
  await failure(await fetch(sync, { method: "POST", headers, body: "{}" }), 403);
  await failure(await fetch(sync, { method: "POST", headers: { ...headers, Origin: "null" }, body: "{}" }), 403);
  await failure(await fetch(sync, { method: "POST", headers: { ...header, Origin: origin }, body: "{}" }), 415);
  await failure(await fetch(sync, { method: "POST", headers: { ...headers, Origin: origin }, body: "{" }), 400);
  await failure(await post("sync", { value: "x".repeat(140_000) }), 413);
  await failure(await fetch(url, { method: "OPTIONS", headers: header }), 405);
  await failure(await fetch(`${origin}/api/watch`, { headers: header }), 404);
});

test("sections require an exact body and a current revision", async t => {
  const { post, read, other } = await fixture(t);
  const original = await read();
  assert.equal(original.explanationProvider, "ollama");
  assert.equal(original.watchVersion, undefined);
  const { revision } = original;
  const body = { revision, section: "" };
  for (const invalid of [{ revision }, { ...body, section: 2 }, { ...body, buildDir: "/" }, { ...body, edits: [] }]) {
    await failure(await post("section", invalid), 400);
  }
  assert.deepEqual(await (await post("section", body)).json(), original);
  await fs.appendFile(other, "\n// changed");
  await failure(await post("section", body), 409);
});

test("watch signals nested sources, ignore rules, build replies and server restarts", async t => {
  const { temp, root, file } = await fixture(t);
  const buildDir = join(temp, "build");
  const reply = join(buildDir, ".cmake/api/v1/reply");
  const modules = join(root, "native/Build");
  const cmake = join(modules, "tools.cmake");
  await fs.mkdir(modules, { recursive: true });
  await fs.writeFile(cmake, "add_custom_target(Tools)");
  await fs.mkdir(reply, { recursive: true });
  await fs.mkdir(join(root, ".git"));
  const options = { watch: true, buildDir };
  const { origin, read, post } = await serve(t, root, undefined, options);
  await failure(await fetch(`${origin}/api/watch`), 403);
  async function version(base = origin) {
    const response = await fetch(`${base}/api/watch`, { headers: header });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(Object.keys(body), ["version"]);
    assert.equal(typeof body.version, "string");
    return body.version as string;
  }
  async function waitForChange(previous: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await delay(50);
      const current = await version();
      if (current !== previous) return current;
    }
    assert.fail("Expected a new watch version");
  }
  // macOS can deliver batched setup events just after the watcher starts.
  await delay(350);
  const initial = await version();
  // Hold the initial scan open until the tracked Build/ change has been published.
  const opendir = fs.opendir;
  t.mock.method(fs, "opendir", async (...args: Parameters<typeof opendir>) => {
    await fs.appendFile(cmake, "\n# changed");
    await waitForChange(initial);
    return opendir(...args);
  }, { times: 1 });
  const before = await read();
  const { revision } = before;
  assert.equal(before.watch, true);
  assert.equal(before.watchVersion, initial);
  let previous = await version();
  assert.notEqual(previous, initial);
  for (const response of [
    await post("section", { revision, section: "" }),
    await post("sync", { revision, edits: [] }),
  ]) {
    const snapshot = await response.json() as Snapshot;
    assert.equal(snapshot.watch, true);
    assert.equal(snapshot.watchVersion, previous);
  }
  await fs.writeFile(join(root, ".git/index.lock"), "");
  await delay(350);
  assert.equal(await version(), previous);
  const replacement = join(temp, "replacement.ts");
  await fs.writeFile(replacement, source.replace(">= 2", ">= 4"));
  for (const write of [
    () => fs.rename(replacement, file),
    () => fs.appendFile(file, "// changed"),
    () => fs.writeFile(join(root, ".gitignore"), "other.js\n"),
    () => fs.writeFile(join(reply, "index-2026-12.json"), '{"objects":[]}'),
  ]) {
    await write();
    previous = await waitForChange(previous);
  }
  const next = await serve(t, root, undefined, options);
  assert.notEqual(await version(next.origin), previous);
});

test("scans only supported in-root sources and honors nested ignore rules without executing code", async t => {
  const { temp, root, read, url } = await fixture(t);
  for (const name of ["dist", ".hidden", "node_modules", "generated", "ignored"]) {
    await fs.mkdir(join(root, name));
    await fs.writeFile(join(root, name, "skip.ts"), "function skip() {}");
  }
  await fs.writeFile(join(root, ".gitignore"), "ignored/\nsrc/skip.ts\n*.jsx\n");
  await fs.writeFile(join(root, "src/.gitignore"), "!keep.jsx\n*.local.ts\n");
  await fs.writeFile(join(root, "src/keep.jsx"), "export const App = () => <button />;");
  for (const name of ["src/skip.ts", "src/a.local.ts", "skip.jsx", "skip.min.js", "lib.d.ts", ".private.js", "skip.txt"]) {
    await fs.writeFile(join(root, name), "function skip() {}");
  }
  await fs.writeFile(join(root, "binary.ts"), Buffer.from([0xff]));
  await fs.writeFile(join(root, "huge.ts"), "x".repeat(512 * 1024 + 1));
  await fs.writeFile(join(temp, "outside.ts"), "function outside() {}");
  await fs.symlink(temp, join(root, "link"), "dir");
  await fs.symlink(join(temp, "outside.ts"), join(root, "link.ts"));
  await assert.rejects(createApp(join(root, "link")));
  await assert.rejects(createApp("."));
  const snapshot = await read();
  assert.equal(snapshot.project, "app");
  assert.equal(snapshot.projectId, createHash("sha256").update(await fs.realpath(root)).digest("hex"));
  assert.equal(snapshot.fileCount, 3);
  assert.deepEqual(snapshot.flows.find(flow => flow.kind === "architecture")!.steps.map(step => step.id).sort(),
    ["other.js", "src/keep.jsx", "src/price.ts"]);
  assert.equal(snapshot.diagnostics.length, 2);
  await fs.rename(root, join(temp, "original"));
  await fs.symlink(join(temp, "original"), root, "dir");
  await failure(await fetch(url, { headers: header }), 409);
});

test("sync reparses a mixed project and writes only the indexed integer spans", async t => {
  const { root, read, post } = await fixture(t);
  const sources = new Map([
    ["src/limit.py", "# 🧭 keep 2\r\ndef limit():\r\n    return 2\r\n"],
    ["Limit.java", "class Limit { static int limit() { return 2; } }\n"],
    ["limit.cpp", "int limit() { return 2; }\n"],
    ["other.hpp", "inline int other() { return 2; }\n"],
  ]);
  for (const [file, text] of sources) await fs.writeFile(join(root, file), text);
  for (const dir of ["venv", "__pycache__", "site-packages", "target", "cmake-build-debug", "third_party"]) {
    await fs.mkdir(join(root, dir));
    await fs.writeFile(join(root, dir, "skip.py"), "def skip(): return 2");
  }
  const before = await read();
  assert.equal(before.fileCount, sources.size + 2);
  const languages = before.flows.filter(flow => flow.kind === "logic").map(flow => flow.scope?.language);
  assert.deepEqual(new Set(languages), new Set(["python", "java", "cpp", "typescript", "javascript"]));
  const edits = [...sources.keys(), "src/price.ts"].map(file => {
    const field = before.fields.find(f => f.file === file && f.kind === "number");
    assert.ok(field && field.value === "2");
    return { id: field.id, value: "25" };
  });
  const body = { revision: before.revision, edits };
  const response = await post("sync", body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), await read());
  for (const [file, text] of sources) {
    assert.equal(await fs.readFile(join(root, file), "utf8"), text.replace("return 2", "return 25"));
  }
  assert.equal(await fs.readFile(join(root, "src/price.ts"), "utf8"), source.replace(">= 2", ">= 25"));
  await failure(await post("sync", body), 409);
});

test("rejects non-integers, overflow, invalid JS and stale Python without partial writes", async t => {
  const { root, other, read, post } = await fixture(t);
  const file = join(root, "count.py");
  const py = "def count(): return 1\n";
  const js = "export function label() { return 2.5.toString(); }";
  await fs.writeFile(file, py);
  await fs.writeFile(other, js);
  const { revision, fields } = await read();
  const python = fields.find(f => f.file === "count.py")!;
  const number = fields.find(f => f.file === "other.js" && f.kind === "number")!;
  for (const value of ["-1", "01", "1.5", "1e3", "2147483648", "2; run()"]) {
    await failure(await post("sync", { revision, edits: [{ id: python.id, value }] }), 400);
  }
  const edit = { id: python.id, value: "0" };
  // 2.toString() is invalid even though the number itself is valid.
  await failure(await post("sync", { revision, edits: [edit, { id: number.id, value: "2" }] }), 400);
  assert.equal(await fs.readFile(file, "utf8"), py);
  assert.equal(await fs.readFile(other, "utf8"), js);
  await fs.appendFile(file, "# changed\n");
  await failure(await post("sync", { revision, edits: [edit] }), 409);
});

test("sync inserts and removes a local JS call only as a standalone edit", async t => {
  const { other, read, post } = await fixture(t);
  const js = "function log() {}\nexport function run() {\n  return 2;\n}\n";
  await fs.writeFile(other, js);
  const { revision, fields } = await read();
  const insert = fields.find(f => f.kind === "insertCall");
  assert.ok(insert);
  assert.deepEqual(insert.options, ["log"]);
  const call = { id: insert.id, value: "log" };
  const literal = { id: fields.find(f => f.file === "other.js" && f.kind === "number")!.id, value: "3" };
  for (const edits of [[call, literal], [literal, call], [{ ...call, value: "log()" }]]) {
    await failure(await post("sync", { revision, edits }), 400);
  }
  assert.equal(await fs.readFile(other, "utf8"), js);
  const response = await post("sync", { revision, edits: [call] });
  assert.equal(response.status, 200);
  const next = await response.json() as Snapshot;
  assert.deepEqual(next, await read());
  assert.equal(await fs.readFile(other, "utf8"), js.replace("return", "log();\n  return"));
  const remove = next.fields.find(f => f.kind === "removeCall");
  assert.ok(remove && next.flows.some(flow => flow.steps.some(step => step.callEdit === remove.id)));
  const restored = await post("sync", { revision: next.revision, edits: [{ id: remove.id, value: "true" }] });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).revision, revision);
  assert.equal(await fs.readFile(other, "utf8"), js);
});

test("sync applies only server-owned node and branch spans and returns the exact new snapshot", async t => {
  const { read, post, file, other } = await fixture(t);
  const before = await read();
  const stat = await fs.stat(other);
  const node = before.fields.find(field => field.file === "src/price.ts" && field.kind === "number")!;
  const branch = before.flows.flatMap(flow => flow.edges).find(edge => edge.field)!;
  const edits = [{ id: node.id, value: "200" }, { id: branch.field, value: "true" }];
  const response = await post("sync", { revision: before.revision, edits });
  assert.equal(response.status, 200);
  const after = await response.json() as Snapshot;
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.projectId, before.projectId);
  assert.equal(after.fields.find(field => field.id === branch.field)?.value, "false");
  assert.deepEqual(after, await read());
  assert.equal(await fs.readFile(file, "utf8"), source.replace("n >= 2", "!(n >= 200)"));
  assert.equal((await fs.stat(other)).ino, stat.ino);
  await failure(await post("sync", { revision: before.revision, edits }), 409);
  const ino = (await fs.stat(file)).ino;
  assert.deepEqual(await (await post("sync", { revision: after.revision, edits: [] })).json(), after);
  assert.equal((await fs.stat(file)).ino, ino);
});

test("rejects the whole batch before writing when an edit would hide graph fields", async t => {
  const { read, post, file, other } = await fixture(t);
  const { revision, fields } = await read();
  const text = fields.find(field => field.value === "yes")!;
  const number = fields.find(field => field.file === "other.js")!;
  const otherBefore = await fs.readFile(other, "utf8");
  for (const value of ["/api/reservations", "password", "x".repeat(40)]) {
    const edits = [{ id: number.id, value: "10" }, { id: text.id, value }];
    await failure(await post("sync", { revision, edits }), 422);
  }
  await failure(await post("sync", { revision, edits: [{ id: number.id, value: "1e2" }] }), 400);
  assert.equal(await fs.readFile(file, "utf8"), source);
  assert.equal(await fs.readFile(other, "utf8"), otherBefore);
});

test("new local type errors block sync but missing dependencies and existing errors do not", async t => {
  const { read, post, file } = await fixture(t);
  const typed = `import { log } from "unavailable";
    const existing: number = "wrong";
    export function price(n: number): "yes" | "no" {
      log(n);
      if (n >= 2) return "yes";
      return "no";
    }`;
  await fs.writeFile(file, typed);
  const { revision, fields } = await read();
  const text = fields.find(field => field.value === "yes")!;
  const limit = fields.find(field => field.file === text.file && field.kind === "number")!;
  await failure(await post("sync", { revision, edits: [{ id: text.id, value: "maybe" }] }), 422);
  assert.equal(await fs.readFile(file, "utf8"), typed);
  const response = await post("sync", { revision, edits: [{ id: limit.id, value: "3.5" }] });
  assert.equal(response.status, 200);
  assert.equal(await fs.readFile(file, "utf8"), typed.replace(">= 2", ">= 3.5"));
});

test("rejects forged paths, layout updates, duplicate or unknown fields and stale disk state", async t => {
  const { read, post, file, other } = await fixture(t);
  const { revision, fields } = await read();
  const id = fields.find(field => field.kind === "number" && field.file === "src/price.ts")!.id;
  const edit = { id, value: "3" };
  for (const edits of [[{ ...edit, file: "../outside.ts" }], [{ ...edit, position: { x: 4 } }],
    [edit, edit], [edit, { id: "../outside.ts", value: "5" }], [{ id, value: 3 }], [{ id, value: "run()" }]]) {
    await failure(await post("sync", { revision, edits }), 400);
  }
  await failure(await post("sync", { revision, edits: [edit], root: "/" }), 400);
  await fs.appendFile(other, "\n// outside change");
  await failure(await post("sync", { revision, edits: [edit] }), 409);
  assert.equal(await fs.readFile(file, "utf8"), source);
});

test("concurrent sync attempts cannot both write the same revision", async t => {
  const { read, post } = await fixture(t);
  const { revision, fields } = await read();
  const id = fields.find(field => field.kind === "number")!.id;
  const replies = await Promise.all(["4", "8"].map(value => post("sync", { revision, edits: [{ id, value }] })));
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  assert.deepEqual(await replies.find(reply => reply.ok)!.json(), await read());
});

function mockApiKey(t: TestContext) {
  const env = process.env;
  const key = randomUUID();
  process.env = { ...env, OPENAI_API_KEY: key };
  t.after(() => { process.env = env; });
  return key;
}

test("Ask uses the server-selected hosted provider, never leaking its key or accepting a client override", async t => {
  const key = mockApiKey(t);
  const { root, read } = await fixture(t);
  const { revision, flows } = await read();
  const payload = { revision, prompt: "Explain this workflow", context: [location(logic(flows, "price"))],
    history: [], allowOnline: true };
  const requests: Request[] = [];
  const replies = [
    () => new Response(key, { status: 401 }),
    () => { throw new Error(key); },
    () => Response.json({ choices: [{ message: { content: null } }] }),
    () => Response.json({ choices: [{ message: { content: JSON.stringify({ ...done, query: key }) } }] }),
  ];
  const { post, read: snapshot } = await serve(t, root, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request.clone());
    const failing = replies.shift();
    if (failing) return failing();
    const value = (await request.json()).response_format.json_schema.schema.properties.op ? done : synthesis("Check the price.");
    return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
  }, { provider: "openai", model: "private-model" });
  assert.equal((await snapshot()).explanationProvider, "openai");
  assert.ok(!JSON.stringify(await snapshot()).includes(key));
  for (const extra of [{ provider: "ollama" }, { model: "other" }, { apiKey: "override" }]) {
    await failure(await post("ask", { ...payload, ...extra }), 400);
  }
  await failure(await post("ask", { ...payload, allowOnline: false }), 409);
  delete process.env.OPENAI_API_KEY;
  const missing = await (await post("ask", payload)).json();
  assert.equal(missing.fallback, true);
  assert.equal(requests.length, 0);
  process.env.OPENAI_API_KEY = key;
  // The last unusable reply also answers the synthesis request that follows it.
  replies.push(replies[3]);
  for (let i = 0; i < 4; i++) {
    const text = await (await post("ask", payload)).text();
    assert.equal(JSON.parse(text).fallback, true);
    assert.ok(!text.includes(key));
  }
  const before = requests.length;
  const result = await (await post("ask", payload)).json();
  assert.equal(result.answer, "Check the price.");
  const request = requests[before];
  assert.equal(request.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.get("Authorization"), `Bearer ${key}`);
  const body = await request.json();
  assert.ok(!JSON.stringify(body).includes(key));
  assert.equal(body.model, "private-model");
  assert.equal(body.store, false);
  assert.equal(body.response_format.json_schema.strict, true);
});

test("Ask keeps the local model on loopback without credentials", async t => {
  mockApiKey(t);
  const requests: Request[] = [];
  const { read, post } = await fixture(t, async (url, init) => {
    requests.push(new Request(url, init));
    return modelResponse(requests.length > 1 ? synthesis("Check the price.") : done);
  });
  const { revision, flows } = await read();
  const context = [location(logic(flows, "price"))];
  assert.equal((await post("ask", { revision, prompt: "Explain this workflow", context, history: [] })).status, 200);
  assert.equal(requests[0].url, "http://127.0.0.1:11434/api/chat");
  assert.equal(requests[0].headers.has("Authorization"), false);
  assert.equal((await requests[0].json()).model, "qwen3-coder:30b");
});
