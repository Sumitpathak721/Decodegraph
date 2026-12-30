# Decodegraph semantic index — schema 1.2

Use this model to answer three different questions: **Which files build this target? Which declaration owns this code? What does this step read or change?** A target, a class scope and a control-flow edge represent different relationships. Joining them by ID keeps those relationships separate, even when names repeat.

The exported JSON comes from [semanticDocument](../server/semantics.ts). [shared.ts](../shared.ts) defines the internal records. Schema 1.2 removes column numbers from source spans. It retains the build provenance, configured source groups, recursive type shapes and decorator names introduced in 1.1.

## Configure CMake

Decodegraph reads the [CMake File API](https://cmake.org/cmake/help/latest/manual/cmake-file-api.7.html) **codemodel-v2**. If your IDE already produced a reply for this checkout, skip to the last command. Otherwise, from decodegraph, set the paths below. Run configure only for a project you trust: CMake can execute project scripts.

```sh
src="/absolute/path/to/Store"
build="/absolute/path/to/Store-build"
mkdir -p "$build/.cmake/api/v1/query"
touch "$build/.cmake/api/v1/query/codemodel-v2"
cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Debug
npm run watch -- "$src" --build-dir "$build" --port 3850
```

Use your normal toolchain, preset and options for the configure step. `CMAKE_BUILD_TYPE` is for single-configuration generators; multi-configuration generators can return Debug and Release together. **No compilation is required** to get membership. decodegraph itself never runs configure, creates the query, or builds the project. Reconfigure after changing CMake inputs or options. A reply is a snapshot of the last configure, not proof that the binaries are current.

### What the target means

For `project(Store)`, `add_library(Pricing STATIC src/Price.cpp)`, `add_executable(StoreApp src/main.cpp)` and `target_link_libraries(StoreApp PRIVATE Pricing)`:

1. Open **Configured targets** and choose a configuration. The `StoreApp` dependency points to `Pricing`, not the reverse. This does **not** mean `main()` calls `price()`.
2. Click `Pricing` to see its indexed sources. Select `src/Price.cpp` to open its component or repository section. Where there is a component, follow the class and method to its logic. A source without a diagram can still be an indexed member. A namespace component can span files outside this target.
3. For an exact list use the export below. The UI limits source previews to 150 entries per target and 5,000 overall. Build dependencies, sanitized library names and artifacts are separate from the logic workflows.

[The reader](../server/codemodel.ts) checks the latest reply index, source/build root match, filenames, target IDs and group indexes. It joins relative paths from the top-level source root or absolute paths inside that root against **already scanned files**. It never scans more files because a reply names them. A shared file can belong to several targets; an unlisted header does not become a member just because a `.cpp` includes it.

Each configured target is a `modules[]` record. This illustrative fragment uses shortened IDs:

```json
{
  "id": "module:pricing-debug",
  "name": "Pricing",
  "kind": "target",
  "sourceUnitIds": ["file:price"],
  "build": {
    "origin": "configured",
    "system": "cmake",
    "projectName": "Store",
    "configuration": "Debug",
    "targetType": "STATIC_LIBRARY",
    "flowId": "cmake-api:0",
    "stepId": "cmake-api:0:node:0",
    "sourcesReported": true,
    "dependencyIds": [],
    "compileGroups": [
      { "language": "CXX", "sourceUnitIds": ["file:price"], "defines": ["RATE"], "includes": ["include"] }
    ],
    "generatedSourceUnitIds": [],
    "generatedCount": 0,
    "unindexedCount": 0
  }
}
```

- `StoreApp.build.dependencyIds` would contain `"module:pricing-debug"`. Match **module IDs**, not target names. Identity uses configuration name, position and CMake's opaque target ID. `projectName` and `targetType` are optional. An unnamed or unsafe configuration gets a numbered label.
- `flowId` and `stepId` locate the target in the **overview diagram** returned by `/api/project`, not a method body. Group language is a CMake tag such as `CXX`, distinct from the parser language `cpp`. Groups preserve safe macro names (`RATE=42` becomes `RATE`) and safe project-relative include directories, not values, external paths, command fragments or compiler flags. A header can have no group.
- `generatedCount` counts reported generated entries, including skipped ones. `generatedSourceUnitIds` contains only indexed generated files. `unindexedCount` includes ignored, missing, unsupported, external or otherwise unmatched entries. Counts can overlap. Generated build-tree files are normally outside the scan.
- A reported list, even `[]`, wins over the manifest. Variables, globs, conditional sources, generator expressions and `target_sources` are reflected **as CMake resolved them**. decodegraph does not run the preprocessor or reparse each file per compile group. A macro or include directory is context, not evidence that a branch ran.
- Without `--build-dir`, or after a rejected reply, the [static parser](../server/buildCmake.ts) uses simple `set` expansion, explicit `add_library`/`add_executable` paths and `target_sources` with a unique declaration in the analyzed files. It cannot evaluate arbitrary CMake. A declared module includes its manifest and matching source files. Its `build` is `{ "system": "cmake", "origin": "declared", "symbolId": "sym:target" }`. MSBuild uses `system: "msbuild"` for explicit compile/header entries. `symbolId` may be omitted from a focused export.
- With a valid reply the configured set replaces static CMake memberships, including inactive targets. If a target omits `sources` entirely, `sourcesReported` is false and same-name declared records may remain **separate** as estimates. The Build declarations diagrams and their symbols remain available regardless. Check scan notes for rejected or omitted records. Import limits include 1 MiB per reply file, 16 MiB total, 16 configurations, 1,000 targets and 100,000 source entries.

## Inspect the actual JSON

Run this in the running app's browser console. These are same-origin, loopback requests; the browser supplies `Origin`. No model call is made.

```js
const headers = { "X-decodegraph": "1", "Content-Type": "application/json" };
const snapshot = await (await fetch("/api/project", { headers })).json();
async function semantic(section = "", flowId) {
  const response = await fetch("/api/semantic", {
    method: "POST", headers,
    body: JSON.stringify({ revision: snapshot.revision, section, flowId })
  });
  if (!response.ok) throw new Error(`Semantic export: ${response.status}`);
  return response.json();
}
const model = await semantic();
console.log(model.modules.filter(m => m.kind === "target"));
```

For a configured example, find **method definitions**, not every class that happens to share a header:

```js
const pricing = model.modules.find(m => m.build?.origin === "configured"
  && m.name === "Pricing" && m.build.configuration === "Debug");
if (!pricing) throw new Error("Choose a target and configuration from the list above");
const members = new Set(pricing.sourceUnitIds);
const methods = model.symbols.filter(s => s.bodyWorkflowId &&
  ["function", "method", "constructor"].includes(s.kind) &&
  s.occurrences.some(o => o.role === "definition" && members.has(o.source.sourceUnitId)));
console.log(methods);
if (methods.length) console.log(await semantic(model.project.section, methods[0].bodyWorkflowId));
```

**Large projects:** above 500 files or 4 MiB the overview has source units and build information but defers code parsing. Inspect `snapshot.sections`, then use `await semantic(snapshot.sections[0].id)` for a section. Run the method filter on that document. Join its units back to overview targets by unit ID. Sections are read-only; a declaration outside the section may not resolve. Static targets declared elsewhere may be absent in the section. A focused request must specify the right section and a logic workflow ID; a configured diagram, class or temporary answer is not a logic workflow.

The [endpoint](../server/index.ts) accepts only `revision`, optional `section` (default `""`) and optional `flowId`. Unknown sections/workflows return 404; 409 means fetch a new snapshot before trying again. A focus selects one workflow, its symbols, parameters, local scopes, references and enclosing owners, not sibling methods or a recursive call graph. Source memberships, group lists, generated IDs and dependency IDs are narrowed to the retained units/modules. Counts remain target-wide. A symbol's `bodyWorkflowId` or node's `opens` can point outside the slice.

## Storage and identity

1. [Project scanning](../server/project.ts) builds an in-memory map of repository-relative paths to decoded text. Large XML documents can remain compressed until their section is requested. See [scan limits](../README.md#large-repositories-and-exclusions).
2. Language adapters record declarations, scopes, type text and uses while parsing. [SemanticBuilder](../server/semantics.ts) resolves pending references, links callable definitions to logic entries and associates uses with the innermost matching statement. Source syntax trees are not the exported data.
3. Internally, `Analysis` has `flows`, `fields`, `diagnostics`, optional `experiences` and `semantic`. Persisted analysis uses `semantic.references` as the single copy of reads/writes, keyed by workflow and step. An editable UI `Field` is a patchable literal, **not** a class member. Configured memberships and navigation are applied to the current snapshot after the analysis cache.
4. The [private cache](../server/cache.ts) is optional, under the OS temporary directory in `decodegraph-cache-<uid>` outside the project. Entries expire after seven days; limits are 8 MiB per entry, 64 MiB and 128 entries overall. This is not a permanent database or an export file in the checkout. Schema 1.2 uses analysis cache generation `v35`. A section can reuse its parsed code while the current build mapping changes.
5. Normal browser responses omit the heavy semantic index. The export projects logic `steps` into `nodes`, restores access lists and leaves unattached uses at the top level. It omits UI positions, editing fields, provider settings and temporary Chat diagrams.

Treat IDs as opaque. `project.id` hashes the real project root, `name` is its basename, `revision` covers scanned inputs and the imported build representation, and `section` identifies the selected partition. The revision is not a Git SHA or a hash of every compiler option. A source-unit ID derives from the relative path; `contentHash` identifies the decoded content. Symbol IDs incorporate scope, kind and adapter identity (e.g. signature or declaration order). Renames, reordering, reconfiguration and section changes can change IDs. Compare locations within one project/revision/section.

## Record reference

The JSON root has `schemaVersion: "1.2"`, `project` and six arrays. Optional properties are omitted, not placeholders.

- `sourceUnits[]`: `{ id, path, language, contentHash, coverage }`. `syntax` means a syntax adapter ran, `structure` means structural facts only, `partial` flags known parse gaps, `deferred` identifies overview files awaiting section analysis. No coverage value guarantees compiler-level correctness.
- `modules[]`: `{ id, name, kind, sourceUnitIds, parentId?, build? }`. Kinds: `module`, `submodule`, `package`, `namespace`, `target`. `parentId` relates nested groupings. A file module, package and several build targets may all contain the same unit.
- `scopes[]`: `{ id, kind, name, parentScopeId, ownerSymbolId? }`. A language-global scope has a null parent. Module, namespace, type, callable and lexical block scopes establish lookup context. A block need not have a symbol.
- `symbols[]`: `{ id, name, kind, scopeId, occurrences, type?, signature?, decorators?, bodyWorkflowId? }`. `scopeId` is **where declared**. To find members of `Product`, find the scope whose `ownerSymbolId` is the class ID, then symbols whose `scopeId` equals that scope ID. Follow the same rule for parameters and locals, including nested blocks. Do not join by name.
- `workflows[]`: `{ id, name, ownerSymbolId, entryNodeId, exitNodeIds, nodes, edges }`. A callable symbol links back through `bodyWorkflowId` when its body has a diagram. Prototypes and unsupported bodies need not have one. Exit IDs are nodes with no outgoing edges; a cycle may have none.
- `references[]`: uses without a represented statement, e.g. initializers. Attached uses are instead on the appropriate node. A full inventory must read **both** locations.

### Symbols and source ranges

The shared vocabulary includes grouping symbols (`namespace`, `package`, `module`, `target`, `script`, `import`), types (`class`, `struct`, `union`, `interface`, `enum`, `enumMember`, `type`), callables (`function`, `method`, `constructor`, `lambda`), bindings (`field`, `property`, `constant`, `variable`, `parameter`, `local`) and structural terms (`element`, `selector`, `block`). Not every adapter emits every kind. Anonymous callables can have generated names. A property accessor can also have a body.

`occurrences[]` holds `{ role: "declaration" | "definition", source: Span }`. A C++ header and out-of-line definition can share one method ID. A signature has ordered `parameters: [{ symbolId }]` and optional `returnType`. Parameter names and types live on the parameter symbols, not copies inside the signature. C++ matching uses qualified owners and signature spelling, not full compiler overload resolution.

Every `Span` contains `sourceUnitId`, one-based `startLine` and `endLine`, and zero-based UTF-16 offsets `start` and `end`. The lines identify the positions of the inclusive start and exclusive end. Offsets distinguish uses on the same line; `text.slice(start, end)` extracts the original range. A declaration span may cover the entire declaration rather than only the identifier.

### Type shapes

`symbol.type` and `signature.returnType` use the same recursive [SymbolType](../server/symbolType.ts). An **absent type** means the adapter did not supply one; `"other"` means spelling is available but the classifier does not claim a more specific shape. It does not infer every runtime value, expand aliases or determine pointer targets.

- `sourceText` preserves adapter-provided type spelling, trimmed. C++ reassembles the base and declarator without the variable name. Use the occurrence span for exact whitespace and syntax. Text longer than 256 UTF-16 units is clipped and marked `truncated: true`; recursion stops at depth 12 with a truncated child.
- `normalized` scalar categories are `number`, `boolean`, `string`, `void`, `other`. For example `double` and `int` both map to `number`; keep the spelling for width/signedness. Python `None` maps to `void`. A named class such as `Product` may be `other`; symbol kind is a different axis.
- `pointer`, `reference`, `array`, `slice` and `nullable` wrap `arguments[0]`. Arrays can have a numeric `extent`. `referenceKind` is `lvalue` or `rvalue`. `qualifiers` such as `const` apply to that particular layer.
- `generic` has a `name` and ordered `arguments`, e.g. `std::vector<int*>`, `Map<string, number[]>` or `dict[str, list[int]]`. Go `map` uses key and value arguments. `tuple`, `union` and `intersection` hold ordered members. `function` marks recognized function-type syntax; a full callable signature is a separate symbol field.
- Shapes are bounded syntax heuristics. Complex declarators, type-level expressions, quoted forward annotations, dependent templates and nested callable signatures may remain opaque or be incomplete. `sourceText` is the fallback, not a compiler-canonical type.

For `const double * const *ptr`, read from the outside in: a pointer to a const pointer to a const number.

```json
{
  "sourceText": "const double * const *",
  "normalized": "pointer",
  "arguments": [{
    "sourceText": "const double * const",
    "normalized": "pointer",
    "qualifiers": ["const"],
    "arguments": [{ "sourceText": "const double", "normalized": "number", "qualifiers": ["const"] }]
  }]
}
```

`int *items[4]` is an array of four pointers; `int (*buffer)[4]` is a pointer to an array. `T&` and `T&&` are references, not two pointer levels. This describes declaration shape only: there is no points-to analysis, lifetime tracking or proof that a pointer is non-null.

### Nodes, edges and uses

Nodes contain `id`, `kind` (`entry`, `action`, `decision`, `result`, `unknown`), `label`, optional `symbolId`, `source` span and `opens`, plus `reads` and `writes`. An edge has `id`, `from`, `to`, optional `kind` and `label`. Logic uses `control` for execution paths. Structural workflows use `contains` or `dependency`. Other diagram projections can show `call` links; the semantic export is not a complete call graph.

For `this->memberPrice += n`, the member access appears in **both** arrays with the same reference span and `mode: "both"`; `n` is a separate read. Example for a statement starting at offset 100:

```json
{
  "name": "this->memberPrice",
  "symbolId": "sym:memberPrice",
  "scopeId": "scope:price",
  "mode": "both",
  "workflowId": "workflow:price",
  "stepId": "node:update",
  "reference": {
    "sourceUnitId": "file:price", "start": 100, "end": 117,
    "startLine": 7, "endLine": 7
  }
}
```

`mode` is `read`, `write` or `both`. To count distinct accesses, deduplicate compound updates by site, scope and symbol. `scopeId` describes the **use**, not the declaration. An absent `symbolId` means unresolved; do not guess by matching a field name. `workflowId` and `stepId` can be absent for unattached uses. Long or complex expressions may be masked as `‹expression›`.

## Language adapters

- [C and C++](../server/cppSymbols.ts): C++ grammar, nested namespaces, records, enums, aliases, declaration/definition occurrences, overload signatures, lambdas and `this->field`. Ambiguous qualifiers may stay unresolved. C-specific syntax, preprocessor branches and implicit instantiations are not compiler-evaluated.
- [Python and Java](../server/managedSymbols.ts): Python folders form dotted packages/submodules; `__init__` is treated as a package initializer. `self` and `cls` can bind fields; `staticmethod` suppresses receiver inference. Java uses declared packages, types, fields, methods, records and annotations. `@ui.register("route")` on a class and `@staticmethod` followed by `@ui.action("save")` on a method produce `decorators: ["ui.register"]` and `decorators: ["staticmethod", "ui.action"]` on the respective symbols. This is source order, not invocation order. Arguments are not copied into `decorators`. Arbitrary wrapper expressions and runtime effects are not resolved.
- [JS, TypeScript and EJS scriptlets](../server/scriptSymbols.ts): TypeScript syntax and checker bindings, file modules, namespaces, type aliases, classes, accessors, parameters, destructuring and callbacks. A TS constructor parameter property has separate field and parameter identities. Recognized decorators use the same names-only array. Static type syntax is not a runtime guarantee.
- [Go, C#, PHP, Ruby and Bash](../server/extraSymbols.ts): Go groups packages by directory and associates receiver methods across files; pointer, slice and simple map shapes are recognized. C# namespaces, records, properties and nullable suffixes; PHP namespaces, members and nullable prefixes; Ruby modules and instance bindings; Bash functions and variables use the shared vocabulary where available. Dynamic lookup, reflection, shell expansion and language-specific attributes are not generally resolved.
- [HTML/CSS](../server/dom.ts), [XML/XAML/plist](../server/xml.ts), [Windows scripts](../server/windowsScripts.ts) and build files use structural workflows. Elements/selectors, commands, script owners and declared targets are not a full language type system. See [supported formats](../README.md#read-only-source-formats).

## Navigating references

`POST /api/references` takes `{ revision, locations: [{ section, flowId, stepId? }] }` with the same headers as `/api/semantic`. Send 1–24 original locations per request. [Details](../src/App.tsx) looks up original locations even for temporary answer nodes, comparisons and simplified groups. The [lookup](../server/references.ts) returns `groups` keyed by symbol identity, `unresolved` spellings and `sectionOnly`. Each group has `section`, `symbolId`, `kind`, `name` and `sites`. Each site includes `role`, `file`, `line`, optionally `context` and a `location` when a diagram can be opened. No model call is involved.

A compound assignment is one site with role `both`. A JS/TS callee can carry `call: true` on its read, including multiple calls in one statement. Other adapters may provide only a navigation target, shown as an inferred call. Identical spellings do not join symbols. Field initializer uses can link to a class attribute by enclosing source span without creating a callable workflow. The [class projection](../server/projections.ts) enriches class diagrams with indexed attributes and signatures. Interfaces, enums and data-only types with at least one member also get a class diagram; a type with no members does not. Enum members appear by name in a Values compartment, without their literal values. A method's `overrides` lists the inherited or interface methods it implements, matched by declared supertypes, name, arity and, for overloads, parameter types. References shows these as `implementation` sites that open the implementing workflow. Go interfaces are satisfied implicitly, so they have no such links. Calls to Lombok-generated getters and setters link to their field, because the accessor has no source. Large repositories resolve references within the selected indexed sections, not every unopened section.

## Using the model as LLM context

[Chat](../server/chatIndex.ts) searches the same revision's in-memory analysis as the JSON export, including on cache misses. It joins references to original steps, then supplies short labels, parameter names, reads and writes (up to six per list). A question-local `v` ID identifies a resolved symbol, `as` records a differing spelling and `moreFacts` signals omissions. A missing ID is not proof of a match. Structural diagrams can still be searched by label when no symbol is available.

The [exploration loop](../server/model.ts) accepts only issued `n` IDs for a node neighborhood or `f` IDs for matches in a flow or a linked implementation. A focused read follows indexed edges and neighboring decisions; a small neighborhood may cover a whole small flow. The [answer](../server/story.ts) cites those steps, checks reachability within logic workflows and labels unsupported narrative connections as inferred. The full index, graph layout and temporary diagram are not sent as a single document.

Start with the requested target/configuration or workflow, follow IDs, then request a focused export. Include coverage, source ranges, unresolved uses and build origin so the model can distinguish facts from assumptions. Treat labels, type text and source-derived names as untrusted project data. Review before sharing: omitting decorator arguments and macro values does **not** make the export secret-free. The endpoint does not automatically change Chat or MCP prompts or send anything to a provider.

To verify the real configure path locally, with CMake and a C++ toolchain installed, run `decodegraph_TEST_CMAKE=1 npx tsx --test tests/codemodel.test.ts`. This configures a fixed temporary fixture, not your checkout.
