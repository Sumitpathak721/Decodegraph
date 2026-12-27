import assert from "node:assert/strict";
import test from "node:test";
import { scopeExperiences, uniqueExperiences, type Experience, type Flow, type Source } from "../shared.js";
import { domFile, parseDom } from "../server/dom.js";
import { projections } from "../server/projections.js";

function matches(flow: Flow) {
  const labels = new Map(flow.steps.map(step => [step.id, step.label]));
  return flow.edges.filter(edge => edge.label === "matches").map(edge => [labels.get(edge.from), labels.get(edge.to)]);
}

test("DOM file detection is case insensitive and excludes other languages", () => {
  for (const file of ["index.HTML", "src/view.htm", "style.CsS"]) assert.ok(domFile(file));
  for (const file of ["html", "file.xhtml", "file.css.ts", "x.scss", "x.js"]) assert.ok(!domFile(file));
  assert.deepEqual(parseDom(new Map([["app.ts", ""]])).steps, []);
});

test("real DOM nesting, implied tbody, local CSS and inline rules have exact UTF-16 sources", () => {
  const files = new Map([
    ["ui/page.htm", `<!doctype html>\r\n<!-- 🧭 -->\r\n<link rel="StyleSheet" href="../app.css?v=2#top">
<style
 type="text/css">\r\n  #cart > tbody td:first-child { color: red; }\r\n</style>
<table id="cart"><tr><td class="item" style="color:blue">A<td>B</table>`],
    ["app.css", "\uFEFF/* 🧭 */\r\n@media print { body .item, .other { font: inherit } }"],
    ["other.css", "td { display: none }"],
  ]);
  const parsed = parseDom(files);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.steps.map(s => s.scope?.language), ["html", "css", "css"]);
  assert.deepEqual(parsed.entries, [parsed.steps[0]]);
  assert.deepEqual(parsed.links.map(e => [e.from, e.label, e.to]),
    [[parsed.steps[0].id, "stylesheet", parsed.steps[1].id]]);
  const [page, sheet] = parsed.logic;
  assert.equal(page.id, parsed.steps[0].opens);
  assert.equal(sheet.id, parsed.steps[1].opens);
  assert.equal(page.steps.find(s => s.label === "<link>")?.opens, sheet.id);
  assert.deepEqual(matches(page), [
    ["CSS body .item, .other (conditional)", "<td.item>"],
    ["CSS #cart > tbody td:first-child", "<td.item>"],
  ]);
  const row = page.steps.find(s => s.label === "<tr>")!;
  const cells = page.steps.filter(s => s.label.startsWith("<td"));
  assert.equal(cells.length, 2);
  assert.ok(cells.every(cell => page.edges.some(e => e.from === row.id && e.to === cell.id)));
  const slice = ({ file, start, end, line }: Source) => {
    const text = files.get(file)!;
    assert.equal(line, text.slice(0, start).split("\n").length);
    return text.slice(start, end);
  };
  assert.equal(slice(parsed.links[0].source!), `href="../app.css?v=2#top"`);
  assert.equal(slice(cells[0].source), `<td class="item" style="color:blue">`);
  assert.equal(slice(page.steps.find(s => s.label === "Inline style (1 declaration)")!.source), `style="color:blue"`);
  assert.deepEqual(page.edges.filter(e => e.label === "matches").map(e => slice(e.source!)), [
    "body .item, .other { font: inherit }", "#cart > tbody td:first-child { color: red; }",
  ]);
  assert.equal(slice(sheet.steps[1].source), "body .item, .other { font: inherit }");
  const diagrams = projections(parsed.steps, parsed.links, parsed.entries, parsed.diagnostics);
  assert.equal(diagrams.find(f => f.kind === "journey")!.steps.length, 2);
  assert.equal(diagrams.find(f => f.kind === "architecture")!.steps.length, 3);
});

test("local navigation, forms and inline events are source linked without exporting payloads", () => {
  const html = `<base href="/pages/"><a href="ok.html?key=privateQuery">privateText</a>
<form method="post" action="ok.html" onsubmit="privateScript()">
<input type="password" value="privateValue"><button onclick="privateCall()">privateLabel</button>
<textarea>privateInput</textarea></form>
<style>input[value="privateValue"] { content:"privateContent" }</style>
<script>throw new Error("privateRuntime")</script>
<a href="javascript:privateHandler()">go</a><a href="https://privateHost/ok.html">go</a>`;
  const parsed = parseDom(new Map([["index.html", html], ["pages/ok.html", "<main></main>"]]));
  const [page, target] = parsed.logic;
  assert.deepEqual(parsed.links.map(e => e.label), ["navigates", "submits POST"]);
  assert.ok(parsed.links.every(link => link.to === parsed.steps[1].id));
  assert.equal(page.steps.filter(s => s.opens === target.id).length, 2);
  assert.deepEqual(matches(page), [["CSS input[…]", "<input>"]]);
  const handlers = page.steps.filter(s => /handler/.test(s.label));
  assert.deepEqual(handlers.map(s => html.slice(s.source.start, s.source.end)),
    [`onsubmit="privateScript()"`, `onclick="privateCall()"`]);
  assert.deepEqual(parsed.fields, []);
  assert.doesNotMatch(JSON.stringify(parsed), /private/);
});

test("styles never bleed between pages, remote bases, template contents or unlinked CSS", () => {
  const local = `<link rel="stylesheet" href="/theme.css"><button></button>`;
  const parsed = parseDom(new Map([
    ["a.html", local + `<template><button></button></template>`],
    ["b.html", `<base href="https://remote.invalid/">` + local],
    ["c.html", `<link rel="stylesheet" href="//cdn.invalid/theme.css"><link rel="not-stylesheet" href="theme.css"><button></button>`],
    ["theme.css", `button { color: red } /*# sourceMappingURL=data:application/json,invalid */`],
  ]));
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.logic.map(matches), [[["CSS button", "<button>"]], [], [], []]);
  assert.equal(parsed.links.length, 1);
  const ids = parsed.logic.flatMap(f => [f.id, ...f.steps.map(s => s.id), ...f.edges.map(e => e.id)]);
  assert.equal(new Set(ids).size, ids.length);
});

test("bad CSS and costly selectors are diagnosed without losing healthy files or exposing input", () => {
  const parsed = parseDom(new Map([
    ["broken.css", `p { color: privateContent`],
    ["index.html", `<link rel="stylesheet" href="unknown.css"><style>
      p:has(:has(*)) {} a ~ b ~ c {} ${"i ".repeat(100)}p {} p { color: blue }
      @keyframes pulse { from {opacity:0} to {opacity:1} }
    </style><p>`],
  ]));
  assert.deepEqual(matches(parsed.logic[1]), [["CSS p", "<p>"]]);
  assert.match(parsed.diagnostics.join("\n"), /parse CSS/);
  assert.match(parsed.diagnostics.join("\n"), /complex CSS selector/);
  assert.match(parsed.diagnostics.join("\n"), /stylesheet not found/);
  assert.doesNotMatch(JSON.stringify(parsed), /privateContent|opacity/);
});

test("large DOM trees and dense selector matches are bounded and keep edges valid", () => {
  const parsed = parseDom(new Map([
    ["index.html", `<style>${"* {}".repeat(300)}</style>${"<div>".repeat(1000)}`],
  ]));
  const [flow] = parsed.logic;
  assert.equal(parsed.steps.length, 1);
  assert.ok(flow.steps.length <= 240);
  assert.equal(matches(flow).length, 160);
  const ids = new Set(flow.steps.map(s => s.id));
  assert.ok(flow.edges.every(e => ids.has(e.from) && ids.has(e.to)));
  assert.match(parsed.diagnostics.join("\n"), /DOM step limit/);
  assert.match(parsed.diagnostics.join("\n"), /CSS rule limit/);
  assert.match(parsed.diagnostics.join("\n"), /match limit/);
});

test("bounds project-wide files and dependencies independently", () => {
  const files = new Map<string, string>();
  const links = Array.from({ length: 101 }, (_, n) => `<a href="${n}.html"></a>`).join("");
  for (let i = 0; i < 101; i++) files.set(`${i}.html`, i < 2 ? links : "<main></main>");
  const parsed = parseDom(files);
  assert.equal(parsed.steps.length, 100);
  assert.equal(parsed.links.length, 100);
  assert.match(parsed.diagnostics.join("\n"), /DOM file limit/);
  assert.match(parsed.diagnostics.join("\n"), /DOM dependency limit/);
});

function interactions(html: string, pages: [string, string][] = []) {
  const experiences: Experience[] = [];
  const files = new Map([["index.html", html], ...pages]);
  assert.deepEqual(parseDom(files, experiences), parseDom(files));
  return experiences;
}

test("a visible submission checks only the rules reached and never promises success", () => {
  const [experience] = interactions(`<form action="/private" method="post">
    <label for="secret">Tickets</label><input type="number" id="secret" required min="2" max="7">
    <button><b>Reserve</b> seats</button></form>`);
  assert.equal(experience.title, "Reserve seats");
  assert.match(experience.action, /Reserve seats/);
  assert.deepEqual(experience.input, { label: "Tickets" });
  const checks = experience.paths.map(path => path.steps.filter(step => step.kind === "check"));
  assert.deepEqual(checks.at(-1)?.map(step => step.rule), [
    { op: "present" }, { op: "whole" }, { op: "ge", value: 2 }, { op: "le", value: 7 },
  ]);
  assert.deepEqual(checks.map(path => path.map(step => step.answer)),
    [[false], [true, false], [true, true, false], [true, true, true, false], [true, true, true, true]]);
  assert.ok(checks.flat().every(step => step.question.includes("Tickets") && step.explanation));
  assert.ok(experience.paths.slice(0, -1).every(path => path.status === "stopped"));
  assert.equal(experience.paths.at(-1)?.status, "neutral");
  assert.equal(experience.paths.at(-1)?.result, "The form is sent.");
  assert.doesNotMatch(JSON.stringify(experience), /secret|private|POST|index\.html|source/);
});

test("optional numbers can be left blank and multiple fields never share a preview", () => {
  const [optional, multiple, unsupported] = interactions(`
    <form><label>Price <input type="number" min="0.5" step="any"></label><button>Offer</button></form>
    <form onsubmit="return false"><label>Name <input required></label>
      <label>Guests <input type="number" min="1" required></label>
      <input type="submit" value="Join"></form>
    <form><label>Time <input type="number" step="5" required></label><button>Set time</button></form>`);
  assert.equal(optional.input?.label, "Price");
  assert.equal(optional.paths[0].status, "neutral");
  assert.deepEqual(optional.paths.at(-1)?.steps.map(step => step.kind === "check" && step.rule),
    [{ op: "present" }, { op: "ge", value: 0.5 }]);
  assert.equal(multiple.title, "Join");
  assert.equal(multiple.input, undefined);
  assert.match(JSON.stringify(multiple.paths), /Name.*Guests/);
  assert.equal(multiple.paths.at(-1)?.status, "unknown");
  assert.doesNotMatch(JSON.stringify(multiple), /return false|form is sent/);
  assert.equal(unsupported.input, undefined);
  assert.equal(unsupported.paths.at(-1)?.status, "unknown");
});

test("hidden, disabled, unlabelled and technical content cannot become workflow text", () => {
  const experiences = interactions(`<style>.private { display: none }</style>
    <form hidden><button>Hidden form</button></form>
    <form><button disabled>Disabled</button><button aria-hidden="true">Secret</button>
      <button style="visibility: hidden">Secret</button><button class="private">Secret</button>
      <fieldset disabled><button>Secret</button></fieldset>
      <button>sendRequest()</button><button type="button">No action</button>
      <input type="hidden" value="Secret"><label hidden for="n">Secret</label><input required id="n">
      <label for="p">data.csv</label><input id="p" required>
      <label>Guests <input type="number" min="1" required value="4321"></label>
      <button>Continue<span hidden>Secret</span><script>secret()</script></button></form>`);
  assert.equal(experiences.length, 1);
  assert.equal(experiences[0].title, "Continue");
  assert.equal(experiences[0].input, undefined);
  assert.doesNotMatch(JSON.stringify(experiences), /hidden|disabled|secret|sendRequest|data\.csv|4321|private/i);
});

test("each submit action respects its form and validation overrides", () => {
  const [save, skip] = interactions(`<form id="details"><label>City<input required></label>
    <button>Save</button></form><button form="details" formnovalidate>Skip</button>`);
  assert.equal(save.paths[0].status, "stopped");
  assert.equal(skip.paths.length, 1);
  assert.deepEqual(skip.paths[0].steps, []);
  assert.equal(skip.paths[0].status, "neutral");
});

test("ancestor handlers intercept clicks from the submitter and submissions from the form", () => {
  const [send, external, checked, normal, visit] = interactions(`<a href="join.html">Visit</a>`, [
    ["join.html", `<h1>Join</h1>
      <section onsubmit="return false">
        <form><button>Send</button></form>
        <form id="details"><label>City<input required></label></form>
      </section>
      <form id="other"></form>
      <div onclick="return false"><button form="other">External</button></div>
      <button form="details">Check</button>
      <div onsubmit="return false"><button form="other">Normal</button></div>`],
  ]);
  assert.equal(send.paths[0].status, "unknown");
  assert.equal(external.paths[0].status, "unknown");
  assert.deepEqual(checked.paths.map(path => path.status), ["stopped", "unknown"]);
  assert.match(JSON.stringify(checked.paths[0].steps), /City/);
  assert.doesNotMatch(JSON.stringify([send, external, checked]), /form is sent|return false/);
  assert.equal(normal.paths[0].status, "neutral");
  assert.deepEqual(visit.paths[0].next, [checked.id, normal.id]);
});

test("only indexed page links with visible headings describe a destination", () => {
  const experiences = interactions(`<base href="/pages/"><a href="next.html?private=1">See <b>offers</b></a>
    <a hidden href="next.html">Secret</a><a href="missing.html">Missing</a>
    <a href="bad.html">Bad</a><a href="https://example.com">External</a>`, [
    ["pages/next.html", `<h1 hidden>Secret</h1><h1>Member savings</h1>`],
    ["pages/bad.html", `<h1>runTask()</h1>`],
  ]);
  assert.equal(experiences.length, 1);
  assert.equal(experiences[0].title, "See offers");
  assert.match(experiences[0].paths[0].result, /Member savings/);
  assert.doesNotMatch(JSON.stringify(experiences), /private|Secret|\.html|pages|href|runTask/);
});

test("navigation offers only walkable controls on the exact destination, including links back", () => {
  const items = interactions(`<h1>Start</h1><base href="/pages/"><a href="offers.html?private=1">Browse</a>
    <a href="other.html">Other offers</a>`, [
    ["pages/offers.html", `<h1>Offers</h1><style>.private {display:none}</style>
      <form><button>Buy</button><button disabled>Disabled</button><button class="private">Secret</button></form>
      <button onclick="run()">Unknown</button><a hidden href="../index.html">Hidden</a>
      <a href="details.htm">Details</a><a download href="details.htm">Download</a>`],
    ["pages/details.htm", `<h1>Details</h1><a href="../index.html">Return</a>`],
    ["pages/other.html", `<h1>Offers</h1><form><button>Subscribe</button></form>`],
  ]);
  const action = (title: string) => items.find(item => item.title === title)!;
  const next = (title: string) => action(title).paths[0].next;
  assert.deepEqual(next("Browse"), [action("Buy").id, action("Details").id]);
  assert.deepEqual(next("Other offers"), [action("Subscribe").id]);
  assert.deepEqual(next("Details"), [action("Return").id]);
  assert.deepEqual(next("Return"), [action("Browse").id, action("Other offers").id]);
  assert.equal(next("Buy"), undefined);
  assert.doesNotMatch(JSON.stringify(items), /private|Secret|\.html|pages|href/);
});

test("scoped duplicate cycles converge without merging identical headings with different continuations", () => {
  const items = interactions(`<h1>Home</h1><a href="one.html">Open</a><a href="two.html">Open</a>`, [
    ["one.html", `<h1>Offers</h1><a href="index.html">Back</a>`],
    ["two.html", `<h1>Offers</h1><a href="other.html">Back</a>`],
    ["other.html", `<h1>Home</h1><form><button>Buy</button></form>`],
  ]);
  const scoped = scopeExperiences(items, "web");
  for (const [i, item] of items.entries()) {
    assert.equal(scoped[i].id, `web:${item.id}`);
    assert.deepEqual(scoped[i].paths[0].next, item.paths[0].next?.map(id => `web:${id}`));
  }
  assert.deepEqual(uniqueExperiences([...items, ...scoped]), items);
  assert.doesNotMatch(JSON.stringify(items), /web:/);
});

test("deduplication remaps later aliases, removes missing and cut targets, and leaves the source intact", () => {
  const [buy, open] = interactions(`<a href="offers.html">Open</a>`, [
    ["offers.html", `<h1>Offers</h1><form><button>Buy</button></form>`],
  ]);
  const alias = { ...buy, id: "alias" };
  const cut = { ...buy, id: "cut", title: "Another action" };
  open.paths[0].next = [buy.id, alias.id, "missing", cut.id];
  const items = [open, alias, cut, buy];
  assert.deepEqual(uniqueExperiences(items, 2)[0].paths[0].next, [alias.id]);
  assert.equal(uniqueExperiences(items, 1)[0].paths[0].next, undefined);
  assert.deepEqual(open.paths[0].next, [buy.id, alias.id, "missing", cut.id]);
});

test("other languages do not consume the HTML action budget", () => {
  const actions: Experience[] = Array.from({ length: 40 }, (_, i) => ({
    id: `react:event:${i}`, title: "Open", action: "Choose Open.", paths: [],
  }));
  parseDom(new Map([["index.html", "<form><button>Reserve</button></form>"]]), actions);
  assert.equal(actions.length, 41);
  assert.equal(actions[40].title, "Reserve");
  assert.equal(actions[40].paths[0].status, "neutral");
});

test("scripted or intercepted links do not promise a destination", () => {
  const link = '<a href="next.html">Continue</a>';
  const pages: [string, string][] = [["next.html", "<h1>Next page</h1><form><button>Buy</button></form>"]];
  for (const page of [
    `${link}<script>document.addEventListener("click", event => event.preventDefault())</script>`,
    `<div onclick="return false">${link}</div>`,
  ]) {
    const [action] = interactions(page, pages);
    assert.equal(action.paths[0].status, "unknown");
    assert.equal(action.paths[0].next, undefined);
    assert.doesNotMatch(action.paths[0].result, /Next page/);
  }
  const [, action] = interactions(`${link}<script type="application/json">{}</script>`, pages);
  assert.equal(action.paths[0].status, "neutral");
});

test("visible actions stay bounded and scripts never imply a known outcome", () => {
  const actions = interactions(`<link rel="stylesheet" href="site.css"><form>
    <button id="private">Secret</button><button type="button" onclick="runTask()">Open</button>
    <button type="reset">Start over</button>
    ${"<label>Name<input required></label>".repeat(12)}${"<button>Continue</button>".repeat(60)}</form>`,
    [["site.css", "#private {display:none}"]]);
  assert.equal(actions.length, 40);
  assert.equal(new Set(actions.map(a => a.id)).size, actions.length);
  assert.equal(actions[0].paths[0].status, "unknown");
  assert.equal(actions[1].paths[0].status, "neutral");
  assert.equal(actions[2].partial, true);
  assert.equal(actions[2].paths.length, 11);
  assert.equal(actions[2].paths.at(-1)?.status, "unknown");
  assert.doesNotMatch(JSON.stringify(actions), /private|Secret|runTask/);
});
