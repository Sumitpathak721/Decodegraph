# decodify — First YouTube Video Script

**Working title:** Stop Jumping Between Files — See Your Source Code as Flowcharts  
**Target length:** 7–9 minutes  
**Tone:** Developer-to-developer, honest about the struggle, then confident about the solution  
**Format:** Screen-recorded demo + voiceover (talking-head optional for intro/outro only)

---

## SCENE 1 — THE PROBLEM (0:00 – 1:00)

**Visual:**  
- **Shot A (POV from corner):** Camera sits behind your left shoulder, slightly low. You're at your desk. You rapidly Alt-Tab / click between open files in VS Code — `utils.ts`, `controllers.js`, `models.py`, `services.go` — hopping from one to another. You say: *"Reading code now a days become slow."*  
- **Shot B:** You grab your hair with both hands, lean back, and let out a dramatic surrender sound: *"Aaah — what a drag."* Confused face, staring at the screen.  
- **Text pops up on screen:** **"I mean really slow."** (Stays for 2 seconds.)

- **Shot C (Laptop screen over your shoulder):** You're on GitHub, staring at an open-source repo you want to contribute to. README open, file tree expanded, no idea where `main` actually lives.  
- **Shot D (POV / face center):** You're lying back, one leg up on the desk, typing a prompt into an AI chat: *"Refactor this whole auth module to use JWT."* You hit Enter. The AI spits out 400 lines of code. You say: *"Or maybe wanted to understand what logic AI actually changes."*

- **Shot E (Face center, talking to camera):** *"In all these cases — open source, AI vibecoding, reviewing a teammate's PR — we still have to read the real code and build a visual mind map in our heads: how are these changes connected? What could break? Where does it even start?"*

**Narrator (audio):**
> "Reading code takes time… *aah — what a drag.* and sometime confusing.
>
> Maybe you're exploring someone's open-source project, Or maybe just hit Enter on an AI prompt and wishing it write exactly as you thought....
>
> In all these cases, we still have to read the real code or if we are lucky enough we handover with documentations. But in all these case, we still have to read, connecting all logic and build a mind map in head. Psycologies says visualizing something become faster for human if they understand things visually then reading.
>
> I alwasy ask my self this qustion: could there be a tool that help us visualize my code? 

**On-screen text:**  
"Reading code is slow · AI wrote it, you didn't · Open source rabbit hole · Can't see the logic"

---

## SCENE 2 — WHAT I TRIED, AND WHERE IT FELL SHORT (1:00 – 1:50)

**Visual:** Screenshots/logos of existing tools appear — Graphify, CodeGraph — overlaid on the same chaotic VS Code background.

**Narrator (audio):**
> "I looked at some exists tools. Tools like Graphify and CodeGraph. They parse your source, they extract methods, they draw relationships between functions. And that's useful — up to a point.
>
> But here's the problem: they mostly parse the method signatures and the call relationships. They lose the *real logic* — the ifs, the branches, the returns, the throws, the loops. You get a graph of *what calls what*, but not *what actually happens inside*.
>
> I tried to extend them, to push them toward token-optimized parsing and deeper heuristics. But in their case, the structure just doesn't hold. They parse methods and relations, and they stop there. The logic stays trapped inside the source files."

**On-screen text:**  
"Graphify · CodeGraph · Parse methods & relationships · Lose real logic"

---

## SCENE 3 — INTRODUCING decodify (1:55 – 2:40)

**Visual:** The decodify app loads. Clean dark interface. Left panel (Explorer) lists: Dependencies, Components, Classes, Method & function logic, User action traces, CMake projects, Build declarations. Main area shows a blank canvas ready for a flow.

**Narrator (audio):**
> "That's why I built decodify — an open-source static analysis tool that turns any source folder into diagrams you can actually click through.
>
> It runs entirely on your machine. It reads your saved files — it never executes your project. And it uses heuristic parsing across JavaScript, TypeScript, Python, Java, C++, C#, Go, PHP, Ruby, Bash and more.
>
> You get five core views: Dependencies, Components, Classes, Method & function logic, and User action traces. Plus build declarations, CMake targets, and repository structure."

**On-screen text:**  
"Decodify — Static source visualization · Runs locally · Never executes your code"

---

## SCENE 4 — DEMO PART 1: LOAD THE SAMPLE & EXPLORE DEPENDENCIES (2:30 – 3:30)

**Visual:** Terminal screen. Commands typed out:

```
npm ci
npm run build
npm start
```

Browser opens `http://127.0.0.1:3849`. The bundled sample project loads — a booking app across React (`Booking.tsx`), Java (`TicketPricing.java`), Python (`waitlist.py`), C++ (`room_capacity.cpp`), TypeScript (`reservations.ts`).

Mouse clicks through Explorer → Dependencies → Component Diagram → `booking (java)` → `TicketPricing` → `pricePerSeatCents`. Double-click to jump to source line.

**Narrator (audio):**
> "Let's load the sample project — a small booking app written across React, Java, Python and C++.
>
> First, Dependencies. This shows component dependencies, not execution order. Click `booking (java)` → `TicketPricing` → `pricePerSeatCents`. Double-click and you land on the exact source line.
>
> Click any node and the Details panel opens — References grouped by symbol: declarations, calls, reads and writes, with direct links back to file and line."

**On-screen text:**  
`npm ci && npm run build && npm start`  
`http://127.0.0.1:3849`  
"Dependencies → Components → Classes → Method logic"

---

## SCENE 5 — DEMO PART 2: CLASS DIAGRAM & METHOD LOGIC FLOWCHART (3:30 – 4:45)

**Visual:** Explorer → Classes → `TicketPricing`. A UML-style class diagram renders: class name at top, Attributes compartment, Methods compartment, External references, Relationships with arrows between classes.

Then click `totalCents` in `TicketPricing.java`. The Method & function logic view opens — a real flowchart: entry flag, decision diamond for `if (seats < 1)`, throw statement as a result node, return statement, call to `pricePerSeatCents`.

Mouse hovers over the `if (seats < 1)` decision diamond. The Yes/No branches highlight separately.

**Narrator (audio):**
> "The Class diagram gives you attributes, method signatures, and relationships — UML style, generated from actual source, not hand-drawn.
>
> Now, Method & function logic. Open `totalCents`. You get a real flowchart: decisions, branches, returns, throws. For JavaScript, TypeScript, Java and C++, `while` and `for` loops expand too. Python expands `while`. The scanner even notes what it skipped, so nothing hides silently."

**On-screen text:**  
"Class diagram · Attributes · Methods · Relationships"  
"Logic flowchart · Decisions · Branches · Returns · Loops"

---

## SCENE 6 — DEMO PART 3: USER ACTION TRACES & CALL PATHS (4:45 – 5:45)

**Visual:** Explorer → User action traces. Entry points grouped by interaction: form submit, button clicks, routes, listeners. Click `submitBooking` from `Booking.tsx`.

Then use **+ Add flow** to pin a second path. Open **Canvas**. Three paths appear side by side, each with a colored number badge and gradient border on its nodes. Mouse clicks "Highlight path 1" — only that path stays bright, others dim.

**Narrator (audio):**
> "User action traces group entry points by interaction — button clicks, key bindings, routes, web requests, console input. Click one and you follow the call path from user action all the way to implementation.
>
> Use **+ Add flow** to pin up to eight paths, then open Canvas. Compare multiple workflows side by side. Highlight each path in its own color. Save the canvas to your browser and walk a teammate, tester, or product owner through the flow."

**On-screen text:**  
"User action traces · Call paths · Canvas (up to 8 paths) · Save canvas"

---

## SCENE 7 — DEMO PART 4: EDIT SOURCE & SYNC TO CODE (5:45 – 6:30)

**Visual:** In Details, select a decision node. Under "Editable values," change an integer in a return statement. Click **Sync**. A review dialog opens showing a diff: old value struck through, new value inserted.

Then show watch mode: edit a file in an external editor, the diagram refreshes automatically.

**Narrator (audio):**
> "decodify isn't just read-only. In Details, you can edit values — strings, booleans, numbers, comparisons — even swap branches or insert and remove calls. Review the diff in the Sync dialog, then **Sync to code** to write changes to disk.
>
> Your project is never executed. Syntax is checked. Yellow borders mark edits, green marks additions — compared against your last Git commit. And with `--watch`, diagrams refresh as files change on disk."

**On-screen text:**  
"Edit values · Swap branches · Sync to code · Watch mode"

---

## SCENE 8 — DEMO PART 5: CHAT, MCP & API (OPTIONAL) (6:30 – 7:00)

**Visual:** Terminal: `npm start -- --provider ollama --model qwen3-coder:30b`. Right panel shows a Chat tab. Type: "What happens when seats is 3 or more?" The model answers with citations from the parsed index.

Then flash the MCP config JSON and the Graph API routes table (`POST /api/graph`, `POST /api/semantic`, etc.).

**Narrator (audio):**
> "Optionally, connect Ollama or OpenAI for Chat. Ask questions in plain language about the code. The model searches the parsed index and cites its sources. Inferred links are marked — they're interpretations, not verified calls.
>
> Need to plug this into your own tools? There's a read-only MCP server over stdio, a Graph API, and a semantic index export — files, modules, scopes, symbols and read/write sites."

**On-screen text:**  
"Chat · MCP server · Graph API · Semantic index export"

---

## SCENE 9 — WHO IS THIS FOR? (7:00 – 7:45)

**Visual:** Quick cuts / on-screen text cards over the app background.

Cards cycle through:
- **Onboarding** — Get started on an unfamiliar codebase: Dependencies → Components → Classes → Method logic
- **User flows** — See what happens when a user clicks, types, or calls a route
- **Long methods** — Understand branches without tracing every line by hand
- **Pre-commit review** — See what you changed, with modified and added items marked on diagrams
- **Walkthroughs** — Pin paths on a canvas and walk a teammate through a flow
- **AI context** — Give another AI tool or script a map of your project via MCP or semantic index

**Narrator (audio):**
> "Here's how developers actually use it: onboarding new team members, tracing user flows, understanding long methods, reviewing changes before a commit, walking stakeholders through a flow, or giving AI tools a map of your project."

---

## SCENE 10 — HOW TO GET STARTED (7:45 – 8:15)

**Visual:** Terminal commands appear on a dark background, typed out character by character.

```
npm ci
npm run build
npm start
```

Then:

```
npm run watch -- "/absolute/path/to/project" --port 3850
```

**Narrator (audio):**
> "You need Node.js 22.14 or later. From the decodify folder:
>
> `npm ci`, `npm run build`, `npm start`.
>
> Open `http://127.0.0.1:3849`. It opens the bundled sample. To analyze your own project:
>
> `npm run watch -- "/absolute/path/to/project" --port 3850`.
>
> Chat is off by default. Add `--provider ollama` or `--provider openai` with a model to turn it on. Everything else works without a model."

---

## SCENE 11 — CTA & OUTRO (8:15 – 9:00)

**Visual:** GitHub repo page. Mouse clicks Star, then Fork, then Issues. README badges visible.

**Narrator (audio):**
> "decodify is open source. Try it on your own codebase. Star the repo, open an issue, or send a pull request. If this helped you see your code more clearly, like and subscribe for more developer tooling demos.
>
> The link to the repo is in the description. Thanks for watching."

**On-screen text:**  
"Open source · Try it · Contribute"  
[Repo URL] · [Social handles]

---

## PRODUCTION NOTES

| Element | Direction |
|---------|-----------|
| **Theme** | Match the app's dark theme (`#0f172a` background, slate borders, emerald `#008669` for selected nodes, amber `#a65705` for modified/inferred). |
| **Cursor** | High-contrast, visible cursor. Slow down on clicks so viewers can follow. |
| **Zoom** | Zoom into the Inspector/Details panel when showing text, so it's readable at 1080p. |
| **Callouts** | Add text overlays for keyboard shortcuts: double-click to open, Enter to follow, Delete to remove. |
| **Music** | Lo-fi / chillhop during demo; slightly more energetic for hook and CTA. Keep low under narration. |
| **Captions** | Burn in captions for accessibility. |
| **Face** | Optional talking-head in a small corner circle only during intro and outro. Pure screen recording works best for dev tools. |
| **Demo project** | Record against the bundled `example/` folder (`Booking.tsx`, `TicketPricing.java`, `waitlist.py`, `room_capacity.cpp`, `reservations.ts`) so the video matches exactly what users see on first run. |

---

## QUICK REFERENCE: KEY FEATURES TO SHOW

1. **Dependencies** — Component dependencies, not execution order
2. **Components** — Classes & functions grouped by file
3. **Classes** — UML-style class diagrams with attributes, methods, relationships
4. **Method & function logic** — Flowcharts with decisions, branches, returns, throws, loops
5. **User action traces** — Entry points grouped by interaction (clicks, routes, listeners)
6. **Canvas** — Pin up to 8 paths, compare side by side, save to browser
7. **Edit & Sync** — Edit values in Details, review diff, Sync to code
8. **Watch mode** — Diagrams refresh as files change on disk
9. **Chat (optional)** — Ollama / OpenAI integration with source citations
10. **MCP & API** — Read-only MCP server, Graph API, semantic index export
