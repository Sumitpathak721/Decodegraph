# DecodeGraph

DecodeGraph turns a source folder into diagrams you can click through: dependencies, components, classes, user action traces and the logic inside each method. It runs on your machine, reads saved files and never executes your project.

- [What you can use it for](#what-you-can-use-it-for)
- [Supported languages](#supported-languages)
- [Set up](#set-up)
- [Configure](#configure)
- [Commands](#commands)
- [Using the app](#using-the-app)
- [Limits](#limits)

## What you can use it for

| Use case | Where to look |
|---|---|
| Get started on an unfamiliar codebase | **Dependencies → Components → Classes → Method & function logic** |
| See what happens when a user clicks, types or calls a route | **User action traces** and **Call paths** |
| Understand a long method and its branches | **Method & function logic** |
| Find where something is declared, called, read or written | **Details → References** |
| Review what you changed before a commit | **Changed files**, with modified and added items marked on diagrams |
| Check build structure and target dependencies | **Build declarations**, **CMake projects**, **Configured targets** |
| Walk a teammate, tester or product owner through a flow | Pin several paths on a canvas and save it |
| Change a threshold, label or condition without hunting for the line | Edit in **Details**, then **Sync to code** |
| Ask questions about the code in plain language | **Chat** (optional model agent) |
| Give another AI tool or script a map of the project | MCP server, Graph API or semantic index export |

DecodeGraph shows **static evidence**. It is not a debugger, compiler or runtime trace, so a connection on a diagram does not prove that the code ran.

## Supported languages

Support is deepest at the top of this table.

| Level | Languages | What you get | Source editing |
|---|---|---|---|
| Best | JavaScript, TypeScript (`.js` `.jsx` `.mjs` `.cjs` `.ts` `.tsx` `.mts` `.cts`) | Components, classes, logic, call links, React and Express events and routes | Strings, booleans, numbers, comparisons, branch swap, add or remove a simple call |
| Strong | Python (`.py` `.pyw`), Java (`.java`), C++ (`.cpp` `.cc` `.cxx` `.h` `.hpp` and related) | Components, classes, logic, call links, user action traces | Plain integers in returns and simple comparisons |
| Good | C# (`.cs`), Go (`.go`), PHP (`.php`), Ruby (`.rb`), Bash (`.sh`) | Components, symbols and logic with branches and returns | Read-only |
| Structure only | HTML, CSS, EJS, XML, XAML, plist, CMD, PowerShell, CMake, MSBuild | Hierarchy, build declarations or script structure | Read-only |

C files (`.c`) are read with the C++ grammar, so some C-only syntax may not parse.

Logic flowcharts expand branches, returns and throws. JS/TS, Java and C++ also expand `while` loops and `for` loops without an initializer or update; Python expands `while`. Other loops, `switch` and `try` blocks are not expanded. The **scan notes** in the Explorer list what was skipped.

## Set up

You need **Node.js 22.14 or later** and npm. These are optional:

- **Git**, to compare your files with the last commit.
- **Ollama** or an **OpenAI API key**, only for Chat.
- **CMake**, only for **Configured targets**.

From the DecodeGraph folder:

```sh
npm ci
npm run build
npm start
```

Open [http://127.0.0.1:3849](http://127.0.0.1:3849). With no folder given, it opens the bundled [sample](example/).

To open your own project and refresh the diagrams as files change:

```sh
npm run watch -- "/absolute/path/to/project" --port 3850
```

Then open [http://127.0.0.1:3850](http://127.0.0.1:3850). Stop the server with Ctrl+C.

## Configure

Settings are command-line options and environment variables, read at startup. Restart the server after changing one.

### Options

| Option | Default | Meaning |
|---|---|---|
| `[project]` | `example/` | Folder to analyze. Relative paths start at the DecodeGraph folder. It cannot be a symlink. |
| `--port <number>` | `3849` | Port on `127.0.0.1`. |
| `--watch` | off | Refresh when files change. `npm run watch` sets it for you. |
| `--build-dir <path>` | none | Existing CMake build folder to read configured targets from. |
| `--provider <ollama\|openai>` | none | Model provider for Chat. Passing `--provider` or `--model` enables Chat. |
| `--model <name>` | `qwen3-coder:30b` with `--provider ollama` | Model for Chat. Required for OpenAI. |

### Environment variables

| Variable | Values | Meaning |
|---|---|---|
| `OPENAI_API_KEY` | your key | Needed for `--provider openai`. Never pass it as an option. |

### Turn Chat on or off

**Chat is off unless you configure a model or provider.** Everything else works without a model. While it is off, the right panel shows only **Details** and the server does not serve `/api/ask` or `/api/story`. The startup line ends with `(agent off)`.

```sh
# Off (no model configured)
npm run watch -- "/path/to/project" --port 3850

# On, with a local model
npm run watch -- "/path/to/project" --port 3850 --model qwen3-coder:30b
```

### Local model with Ollama

```sh
ollama pull qwen3-coder:30b
ollama serve    # skip if Ollama is already running
npm start -- "/path/to/project" --provider ollama
```

DecodeGraph connects to Ollama on `127.0.0.1:11434`. Choose another installed model that supports structured output with `--model`. For offline use, pick a local model and disable cloud access in Ollama.

### OpenAI

```sh
export OPENAI_API_KEY="..."
npm start -- "/path/to/project" --provider openai --model gpt-4.1-mini
```

The model must support Chat Completions with strict JSON Schema. DecodeGraph calls only `https://api.openai.com/v1/chat/completions` with `store: false`, asks you to confirm before sending, and never switches providers on its own.

**Privacy:** Chat sends source-derived data to the provider you chose. Labels can contain proprietary code, names and literal values. Use OpenAI only if your project allows sharing that data. Provider retention policies and charges may apply.

### CMake targets

DecodeGraph reads an existing CMake **codemodel-v2** reply. It never runs CMake itself.

```sh
npm run watch -- "/path/to/source" --build-dir "/path/to/build" --port 3850
```

See [how to generate the reply](docs/semantic-index.md#configure-cmake).

## Commands

Run these from the DecodeGraph folder. Keep the `--` before your own arguments.

| Command | What it does |
|---|---|
| `npm ci` | Install dependencies. |
| `npm run build` | Type-check and build the UI into `dist/`. Run again after UI changes. |
| `npm start -- [project] [options]` | Start the app. Refresh with **Reload from disk**. |
| `npm run watch -- [project] [options]` | Start the app and refresh on file changes. |
| `npm run --silent mcp -- <project> [--build-dir <path>]` | Start the read-only MCP server over stdio. |
| `npm test` | Run the tests. |
| `DECODEGRAPH_TEST_CMAKE=1 npm test` | Also test against a real CMake configure of a small temporary fixture. |

### MCP server

Add this to your MCP client's configuration to let it query the graph. The MCP tools cannot change files or call a model. Connect only clients you trust, because labels and paths can be proprietary.

```json
{
  "mcpServers": {
    "decodegraph": {
      "command": "npm",
      "args": ["run", "--silent", "--prefix", "/absolute/path/to/DecodeGraph", "mcp", "--", "/absolute/path/to/project"]
    }
  }
}
```

### Graph operations

The MCP tools and `POST /api/graph` (body `{ revision, operation, input }`) support the same operations:

| Operation | Returns |
|---|---|
| `show` | The full indexed flow for a symbol, for example `{ "symbol": "submitBooking" }`. |
| `links` | The shortest directed path, for example `{ "from": "submitBooking", "to": "reserve" }`. |
| `edges` | Incoming and outgoing relationships of a symbol or step. |
| `search_nodes` | Matching steps, for example `{ "section": "", "query": "reserve" }`. |
| `get_callers`, `get_callees` | Callers, or calls and implementations. |
| `get_related_workflows` | Flows that overlap a source location. |
| `get_dependency_path` | A directed path between two steps in one flow. |
| `get_source_context` | A step and its neighbouring labels, not file contents. |
| `change_impact` | Changed methods/functions, their callers, and affected user actions for current source edits. |

A symbol is an exact name, a flow ID or a `{ section, flowId, stepId? }` location. Search covers the overview and requested sections, not every unopened file. An empty path means none was found.

### HTTP API

All routes are loopback only and need the header `X-DecodeGraph: 1`. POST requests also need a matching `Origin` and `Content-Type: application/json`.

| Route | Purpose |
|---|---|
| `GET /api/project` | Current project, diagrams and `revision`. |
| `GET /api/watch` | Change counter, only with `--watch`. |
| `POST /api/section` | Open one section of a large repository. |
| `POST /api/sync` | Write reviewed Inspector edits to source. |
| `POST /api/graph` | Graph operations above. |
| `POST /api/references` | Declarations, calls, reads and writes for diagram steps. |
| `POST /api/semantic` | [Semantic index export](#semantic-index). |
| `POST /api/ask`, `POST /api/story` | Model answers, only when `--provider` or `--model` is configured. |

## Using the app

### Explore

- **Click** a node to inspect it in **Details**. **Double-click**, press **Enter** or use **Open** to follow a link.
- Click a folder in the Explorer to open or close it. **Overview**, its first entry, lists everything inside with search and paging. A folder with one entry shows that entry directly.
- **Details → References** groups declarations, calls, reads and writes by symbol. **Diagram connections** lists incoming and outgoing links.
- Arrows on **Dependencies** show dependencies, not execution order. **Classes** shows attributes and method signatures.
- In the sample, try **Dependencies → Component Diagram**, then `booking (java)` → `TicketPricing` → `pricePerSeatCents`.

### User action traces

Entry points are grouped by interaction: Python buttons, key bindings, Qt signals, `@command` phrases and routes; Java listeners and Spring mappings; C# click handlers; Go, Ruby and PHP web requests; and console input. XML and XAML controls need a binding. MSBuild projects can supply named targets, and XML plists app shortcuts. Native C++ and C# desktop commands are grouped by their toolbar and menu definitions.

A file extension alone does not imply an action. A definition does not prove the control is visible or enabled at runtime. Use **Explore implementation** to open the code behind a step.

### Compare workflows

Use **+ Add flow** or **Details → Add step to canvas**, select up to eight paths, then **Canvas**. Click a numbered path to focus it. **Save canvas** stores it in this browser, not in your project.

### Chat

Available when `--provider` or `--model` is configured.

- Ask about a named symbol or topic, or say “this workflow” or “the selected node” to use the current view.
- Each question includes the conversation so far, up to the last 10 exchanges or 8,000 characters. Chat clears when you reload or the source changes.
- The model searches the parsed index and reads only nearby steps (at most six operations and 128 steps per question).
- Use the **Explain** toggle in the toolbar to simplify the current flowchart into fewer, clearer steps and post the explanation in Chat. Toggle it off to return to the original diagram.
- **References** lists the sources. **Show on canvas** opens a matching flowchart or a temporary diagram built for the answer. Dashed **Inferred** links are interpretations, not verified calls.
- Answers can be wrong. Check the referenced code.

### Edit source

Edit values in **Details**, review them with **Sync**, then **Sync to code**. Canvas layout, removals and saved canvases stay in your browser; only **Sync to code** writes files.

- **JS/TS:** strings, booleans, non-negative decimals, comparisons and branch swaps. You can also add a call to, or remove a standalone call of, a parameterless top-level function in the same file.
- **Python, C++ and Java:** plain integers from `0` to `2147483647` in direct returns or simple comparisons with an identifier.

**Before syncing**, commit or back up your work and pause autosave and formatters. Writes are not atomic across files and rollback is best effort. If a rollback is incomplete, check the affected files and `.decodegraph-*.tmp` backups. Then run your project's build and tests.

### Customize a diagram

**Delete selected**, or the Delete or Backspace key, hides an item without touching code. **Undo**, **Redo** and **Reset diagram** manage removals. **Auto layout** rearranges boxes.

### Change highlighting

Yellow borders mark edits and green borders mark additions, compared with the last Git commit when there is one. Without Git history, DecodeGraph compares with earlier scans, so a first scan cannot show older edits.

### Semantic index

`POST /api/semantic` exports the parsed model: files, modules, scopes, symbols and read/write sites. It calls no model. The export can contain proprietary source-derived text. See the [schema reference and examples](docs/semantic-index.md).

## Limits

### Large repositories and exclusions

- Above **500 source files or 4 MiB**, components are read-only and you work by section: **Browse … sections** loads up to 60 files and 512 KiB at a time. Calls across sections may be missing. Open a smaller folder to enable edits.
- Diagrams over 150 steps or 300 edges are shown as a list with direct connections.
- The scanner accepts up to 20,000 source files and 128 MiB, plus a separate budget for XML (20,000 files, 1 GiB uncompressed, 128 MiB stored).
- It skips files over 512 KiB, binary files, unsupported encodings, symlinks, hidden entries, TypeScript declaration files, minified, bundled and generated files, and folders such as `node_modules`, `vendor`, `dist` and `build` (the exact name `Build` is kept). It honors part of `.gitignore`.
- Analysis is cached in `decodegraph-cache-<uid>/` under the system temporary folder, not in your project. The cache can contain source text and expires after seven days.

### Read-only source formats

- **C#, Ruby, PHP, Go and Bash**, including their common file variants such as `.csx`, `.rake`, `Gemfile` and `.phtml`.
- **Windows scripts:** `.cmd`, `.bat`, `.ps1`, `.psm1`.
- **Build files:** `.sln`, `.csproj`, `.vcxproj`, `.fsproj`, `.vbproj`, `CMakeLists.txt`, `.cmake`. Conditions and variables may change what is really built.
- **XML, XAML and XML plist:** element hierarchy only, without text or attribute values (up to 100 documents and 4,000 elements).
- **HTML, CSS and EJS:** static structure and selector matching. Scripts are not run and templates are not rendered.

Last updated: 2026-12-27
