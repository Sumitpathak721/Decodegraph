import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { analyze, programFor } from "../server/analyze.js";
import type { ExperiencePath } from "../shared.js";

const booking = await readFile(new URL("../example/Booking.tsx", import.meta.url), "utf8");
const reservations = await readFile(new URL("../example/reservations.ts", import.meta.url), "utf8");

function workflows(page: string, handler = "") {
  const files = new Map([["page.tsx", page], ["handler.ts", handler]]);
  return analyze(files, programFor(files)).experiences ?? [];
}

function checks(path: ExperiencePath) {
  return path.steps.filter(step => step.kind === "check");
}

test("Booking: validation precedes submission and only reachable, displayed replies become results", () => {
  const [flow] = workflows(booking, reservations);
  assert.equal(flow.title, "Reserve seats");
  assert.match(flow.action, /Reserve seats/);
  assert.deepEqual(flow.input, { label: "Seats" });
  const [blank, invalid, limit, stock, confirmed] = flow.paths;
  assert.deepEqual(flow.paths.map(p => p.status), ["stopped", "stopped", "stopped", "stopped", "success"]);
  assert.deepEqual(flow.paths.map(p => checks(p).map(c => c.answer)),
    [[false], [true, false], [true, true, false], [true, true, true, false], [true, true, true, true]]);
  assert.deepEqual(checks(confirmed).map(c => c.rule), [
    { op: "present" }, { op: "and", rules: [{ op: "whole" }, { op: "ge", value: 1 }] },
    { op: "le", value: 4 }, { op: "le", value: 3 },
  ]);
  assert.ok([blank, invalid].every(path => path.steps.every(s => s.kind === "check")));
  assert.match(checks(invalid)[1].question, /positive whole number/);
  assert.match(checks(limit).at(-1)!.explanation, /4/);
  assert.match(checks(stock).at(-1)!.explanation, /3/);
  assert.equal(limit.result, "Booking limit exceeded.");
  assert.equal(stock.result, "Not enough seats available.");
  assert.equal(confirmed.result, "Booking confirmed.");
  assert.doesNotMatch(JSON.stringify(flow),
    /Enter a positive|saved|persisted|req\.|fetch|\.tsx|handler|submitBooking|FormData|api\/bookings|onSubmit|JSON/);
});

test("rebinds changed labels, names, request keys, comparison direction and thresholds", () => {
  const page = booking.replace("Seats ", "Guests ").replaceAll('"seats"', '"people"')
    .replace("Reserve seats", "Invite friends").replace("{ seats }", "{ places: seats }");
  const route = reservations.replace("?.seats", "?.places").replace("seats > 4", "!(seats > 8)").replace("available = 3", "available = 7");
  const [flow] = workflows(page, route);
  assert.equal(flow.title, "Invite friends");
  assert.deepEqual(flow.input, { label: "Guests" });
  const limit = checks(flow.paths.find(p => p.result === "Booking limit exceeded.")!).at(-1)!;
  assert.deepEqual(limit.rule, { op: "le", value: 8 });
  assert.equal(limit.answer, true);
  assert.deepEqual(checks(flow.paths.find(p => p.result === "Not enough seats available.")!).at(-1)!.rule,
    { op: "le", value: 7 });
});

test("a stringified request needs an unambiguous JSON content type to predict the reply", () => {
  const header = 'headers: { "Content-Type": "application/json" },';
  for (const replacement of ["", 'headers: { "Content-Type": "text/plain" },',
    'headers: { "Content-Type": "application/json", "content-type": "text/plain" },',
    `${header} headers: {},`]) {
    const [flow] = workflows(booking.replace(header, replacement), reservations);
    assert.equal(flow.input, undefined);
    assert.equal(flow.paths.at(-1)?.status, "unknown");
    assert.ok(flow.paths.every(path => path.status !== "success"));
  }
  const [valid] = workflows(booking.replace(header, 'headers: { "content-type": "Application/JSON; charset=UTF-8" },'), reservations);
  assert.equal(valid.paths.at(-1)?.result, "Booking confirmed.");
});

test("unmodeled form validation cannot be skipped on the way to a success message", () => {
  const form = `<form onSubmit={e => { e.preventDefault(); toast.success("Saved."); }}>
    <label>Email<input type="email" required /></label>
    <label>Name<input required /></label><button>Save</button></form>`;
  const [flow] = workflows(form);
  assert.deepEqual(flow.paths.map(p => p.status), ["unknown"]);
  assert.doesNotMatch(JSON.stringify(flow), /Saved/);
  for (const page of [form.replace("<form ", "<form noValidate "), form.replace("<button>", "<button formNoValidate>")]) {
    assert.equal(workflows(page)[0].paths[0].result, "Saved.");
  }
});

test("without native validation the application guard itself can display its error", () => {
  const [flow] = workflows(booking.replace("<form ", "<form noValidate "), reservations);
  const error = flow.paths.find(path => path.result === "Enter a positive whole number of seats.");
  assert.ok(error);
  assert.equal(checks(error)[0].answer, false);
  assert.equal(checks(error)[0].rule?.op, "and");
  assert.equal(error.steps[0].kind, "operation");
});

test("a less restrictive form preserves later whole-number and edited minimum checks", () => {
  const [flow] = workflows(booking.replace('min="1"', 'min="1" step="any"'), reservations.replace("seats < 1", "seats < 2"));
  const error = flow.paths.find(path => path.result === "Enter a positive whole number of seats.");
  assert.ok(error);
  assert.deepEqual(checks(error).map(step => step.rule), [
    { op: "present" }, { op: "ge", value: 1 },
    { op: "and", rules: [{ op: "whole" }, { op: "ge", value: 2 }] },
  ]);
  assert.deepEqual(error.steps.map(step => step.kind), ["check", "check", "operation", "check"]);
});

test("ambiguous, unsupported or mismatched bindings do not offer a numeric preview or invent a result", () => {
  for (const [page, route] of [
    [booking.replace('.get("seats")', '.get("different")'), reservations],
    [booking, reservations.replace("?.seats", "?.quantity")],
    [booking, reservations.replace("available = 3", "available = capacity()")],
    [booking, reservations + `app.post("/api/bookings", reserve);`],
    [booking.replace("min=", 'step="2" min='), reservations],
    [booking.replace("window.alert(await response.text());", ""), reservations],
    [booking.replace("response.text()", "other.text()"), reservations],
    [booking, reservations.replace("seats < 1", "isExpired()")],
  ]) {
    const [flow] = workflows(page, route);
    assert.equal(flow.input, undefined);
    assert.ok(flow.paths.some(path => path.status === "unknown"));
    assert.doesNotMatch(JSON.stringify(flow), /Booking confirmed|api\/bookings|capacity\(|isExpired/);
  }
});

test("labelled click follows an imported helper and returns to the caller in order", () => {
  const [flow] = workflows(`import { show } from "./handler.js";
    const view = <button onClick={() => {
      if (!isLoggedIn) return toast.error("Sign in first.");
      show();
      toast.success("Welcome back.");
    }}>Open <strong>account</strong></button>;`,
  `export function show() { alert("Please wait."); }`);
  assert.equal(flow.title, "Open account");
  assert.deepEqual(flow.paths.map(p => [checks(p)[0].answer, p.result]),
    [[false, "Sign in first."], [true, "Welcome back."]]);
  assert.equal(flow.paths[0].steps.length, 1);
  assert.match(JSON.stringify(flow.paths[1].steps[1]), /Please wait/);
});

test("input change checks read the labelled control, not a similarly named variable", () => {
  const page = `<div><label htmlFor="qty">Quantity</label>
    <input id="qty" type="number" onChange={event => {
      const count = Number(event.currentTarget.value);
      if (count > 10) return alert("Too many.");
      alert("Within range.");
    }}/></div>`;
  const [flow] = workflows(page);
  assert.deepEqual(flow.input, { label: "Quantity" });
  assert.deepEqual(checks(flow.paths[0])[0].rule, { op: "le", value: 10 });
  assert.equal(workflows(page.replace("event.currentTarget", "other.currentTarget"))[0].input, undefined);
});

test("only the exact displayed reply to a matched request becomes a result", () => {
  const page = `<button aria-label="Join" onClick={async () => {
    if (!confirm("Join now?")) return alert("Cancelled.");
    const response = await fetch("/join", {method: "POST"});
    alert(await response.text());
  }} />`;
  const [flow] = workflows(page, `app.post("/join", (req, res) => res.send("Welcome."));`);
  assert.equal(flow.title, "Join");
  assert.deepEqual(flow.paths.map(p => [checks(p)[0].answer, p.result]), [[false, "Cancelled."], [true, "Welcome."]]);
  assert.equal(flow.input, undefined);
});

test("unknown effects, recursive helpers, opaque loops and unsafe messages are not presented as successes", () => {
  const flows = workflows(`function repeat() { repeat() }
    const view = <>
      <button onClick={repeat}>Again</button>
      <button onClick={() => { save(); alert("Stored."); }}>Save</button>
      <button onClick={() => { while (flag) run(); toast.success("Done."); }}>Run</button>
      <button onClick={() => alert("secret=123")}>Review</button>
      <button onClick={missing}>Continue</button>
    </>`);
  assert.equal(flows.length, 5);
  assert.ok(flows.every(f => f.paths.length === 1 && f.paths[0].status === "unknown"));
  assert.doesNotMatch(JSON.stringify(flows), /secret|123|missing|Stored|Done|\.tsx|onClick/);
});
