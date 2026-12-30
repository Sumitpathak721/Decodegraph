export type Source = { file: string; line: number; start: number; end: number };
export const languages = {
  python: "Python", java: "Java", cpp: "C++", typescript: "TypeScript", javascript: "JavaScript",
  csharp: "C#", dotnet: ".NET", ruby: "Ruby", php: "PHP", go: "Go", bash: "Shell",
  cmd: "CMD", powershell: "PowerShell", cmake: "CMake", html: "HTML", css: "CSS", xml: "XML",
} as const;
export type Language = keyof typeof languages;
export type Scope = {
  language: Language;
  module: string;
  containers: string[];
  wrappers: string[];
};
// Offsets refer to the exact indexed revision, in TypeScript's UTF-16 units.
export type Field = Source & {
  id: string;
  label: string;
  kind: "string" | "number" | "boolean" | "operator" | "invert" | "choice" | "insertCall" | "removeCall";
  value: string;
  options?: string[];
  integerOnly?: boolean;
};
export function isCallField(field: Field) {
  return field.kind === "insertCall" || field.kind === "removeCall";
}

export function boundedInteger(value: string) {
  return /^(?:0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 2_147_483_647;
}

export const sensitiveName = /password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|bearer|-----BEGIN/i;

// Only identifier paths and boolean/null checks qualify. Never unmask
// quoted values, calls, comments, indexing or arbitrary expressions.
export function memberQuestion(raw: string): string | undefined {
  if (raw.length > 240 || sensitiveName.test(raw)) return;
  let text = raw.trim();
  while (/^\([\s\S]*\)$/.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/^(!\s*|not\s+)\(([^()]*)\)$/, "$1$2").trim();
  const match = /^(!\s*|not\s+)?([a-zA-Z_]\w*(?:\s*(?:->|\.)\s*[a-zA-Z_]\w*)*)(?:\s*(===?|!==?|\bis not\b|\bis\b)\s*(true|false|True|False|nullptr|null|NULL|None|undefined))?$/.exec(text);
  if (!match) return;
  const [, negation, path, op, value] = match;
  if (negation && op) return;
  const parts = path.split(/\s*(?:->|\.)\s*/);
  if (parts.some(name => name.length >= 32 && (/\d{6}|[a-f0-9]{24}/i.test(name)
    || (name.match(/[a-z]{3,}/g)?.length ?? 0) < 2))) return;
  const field = parts.at(-1)!;
  if (parts.length === 1 && !/^(?:m_|m[A-Z]|_[A-Za-z])/.test(field)) return;
  const words = field.replace(/^(?:m_|m(?=[A-Z])|_)/, "").replace(/^[bp](?=[A-Z])/, "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_+/g, " ").trim().toLowerCase().replace(/\bcmd\b/g, "command");
  if (!words || /\w{32}/.test(words)) return;
  const negative = !!negation || op === "!=" || op === "!==" || op === "is not";
  if (value && (op === "!==" || op === "===" || op.startsWith("is"))) {
    return `Is the value of “${words}” ${negative ? "anything other than" : "exactly"} ${value}?`;
  }
  if (value && !/^(?:true|false)$/i.test(value)) {
    return `Is ${words} ${negative ? "present" : "missing"}?`;
  }
  const not = negative !== (value?.toLowerCase() === "false") ? "not " : "";
  const state = /^(is|are|has|have|can|should|will|was|were) (.+)$/.exec(words);
  if (state?.[1] === "is" && !state[2].includes(" ")) return `Is it ${not}${state[2]}?`;
  if (state && !not) return `${state[1][0].toUpperCase()}${state[1].slice(1)} ${state[2]}?`;
  if (state) return `Is the “${words}” flag off?`;
  if (words.endsWith(" spawned")) return `Has the ${words.slice(0, -8)} ${not}been started?`;
  if (words.startsWith("show ")) return `Should the app ${not}${words}?`;
  return `Is ${words} ${not}set?`;
}

// Offsets are zero-based UTF-16, end exclusive. Lines are one-based.
export type SymbolSpan = {
  sourceUnitId: string; start: number; end: number;
  startLine: number; endLine: number;
};
export type SymbolKind = "namespace" | "package" | "module" | "class" | "struct" | "union" | "interface"
  | "enum" | "enumMember" | "type" | "field" | "property" | "constant" | "method" | "constructor"
  | "function" | "lambda" | "parameter" | "local" | "variable" | "block" | "import" | "element"
  | "selector" | "target" | "script";
export type SymbolType = {
  sourceText: string;
  normalized: "number" | "boolean" | "string" | "void" | "other" | "pointer" | "reference" | "array"
    | "function" | "generic" | "union" | "intersection" | "nullable" | "tuple" | "map" | "slice";
  qualifiers?: string[];
  referenceKind?: "lvalue" | "rvalue";
  name?: string;
  arguments?: SymbolType[];
  extent?: number;
  truncated?: boolean;
};
export type CodeSymbol = {
  id: string; kind: SymbolKind; name: string; scopeId: string;
  occurrences: { role: "declaration" | "definition"; source: SymbolSpan }[];
  type?: SymbolType;
  signature?: { parameters: { symbolId: string }[]; returnType?: SymbolType };
  decorators?: string[];
  bodyWorkflowId?: string;
  // Inherited method declarations this method implements or overrides.
  overrides?: string[];
};
export type SymbolUse = {
  name: string; symbolId?: string; reference: SymbolSpan; scopeId: string;
  mode: "read" | "write" | "both"; call?: true; workflowId?: string; stepId?: string;
};
export type CompileGroup = {
  language: string; sourceUnitIds: string[]; defines: string[]; includes: string[];
};
export type SemanticModule = {
  id: string; name: string; kind: "module" | "submodule" | "package" | "namespace" | "target";
  sourceUnitIds: string[]; parentId?: string;
  build?: { system: "cmake" | "msbuild"; origin: "declared"; symbolId?: string }
    | { system: "cmake"; origin: "configured"; configuration: string; flowId: string; stepId: string;
        sourcesReported: boolean;
        targetType?: string; projectName?: string; dependencyIds: string[]; compileGroups: CompileGroup[];
        generatedSourceUnitIds: string[]; generatedCount: number; unindexedCount: number };
};
export const semanticVersion = "1.2";
export type SemanticIndex = {
  schemaVersion: typeof semanticVersion;
  sourceUnits: { id: string; path: string; language: Language | "unknown"; contentHash: string;
    coverage: "syntax" | "structure" | "deferred" | "partial" }[];
  modules: SemanticModule[];
  scopes: { id: string; kind: SymbolKind | "global"; name: string; parentScopeId: string | null; ownerSymbolId?: string }[];
  symbols: CodeSymbol[];
  references: SymbolUse[];
};

export type Step = {
  id: string;
  symbolId?: string;
  span?: SymbolSpan;
  reads?: SymbolUse[];
  writes?: SymbolUse[];
  kind: "entry" | "action" | "decision" | "result" | "unknown";
  label: string;
  source: Source;
  members?: Source[];
  handoff?: { from: string; to: string; relation: string };
  scope?: Scope;
  restricted?: boolean;
  change?: "added" | "modified";
  callEdit?: string;
  insertCall?: string;
  fields: string[];
  opens?: string;
  section?: string;
};
export type Connection = {
  id: string;
  kind?: "control" | "contains" | "dependency" | "call";
  source?: Source;
  from: string;
  to: string;
  label?: string;
  field?: string;
};
export type Flow = {
  id: string;
  ownerSymbolId?: string;
  entryNodeId?: string;
  exitNodeIds?: string[];
  name: string;
  scope?: Scope;
  kind: "journey" | "architecture" | "component" | "logic";
  // Component diagrams append referenced declarations after their own nodes.
  ownedCount?: number;
  // Key the compartments by step ID: a local diagram edit may hide any row.
  classDiagram?: {
    name: string; kind: SymbolKind;
    members: { id: string; kind: "value" | "attribute" | "method"; signature: string }[];
  };
  entrances?: string[][];
  options?: { path: string[]; step: string; flow?: string }[];
  steps: Step[];
  edges: Connection[];
};
// Inspector navigation and server graph queries should resolve the same implementation.
export function sourceTarget(flows: Flow[], site: Source | Pick<Source, "file">) {
  if (!("start" in site)) {
    // Configured sources identify a file, not an executable line. Prefer its
    // owning component, not a caller that happens to mention that file.
    let summary;
    for (const flow of flows) {
      if (!flow.id.startsWith("component:") && !flow.id.startsWith("class:") && flow.kind !== "logic") continue;
      for (const step of flow.steps.slice(0, flow.ownedCount)) {
        if (step.source.file === site.file) return { flow, step, distance: 0 };
        if (!summary && step.members?.some(m => m.file === site.file)) summary = { flow, step, distance: 0 };
      }
    }
    return summary;
  }
  type Match = { flow: Flow; step: Step; distance: number };
  let enclosing: Match | undefined;
  let sameLine: Match | undefined;
  for (const flow of flows) {
    if (flow.kind !== "logic" && flow.kind !== "component") continue;
    for (const step of flow.steps) {
      const span = step.source;
      if (span.file !== site.file) continue;
      if (span.start <= site.start && span.end >= site.end) {
        const distance = span.end - span.start;
        if (!enclosing || distance < enclosing.distance || (distance === enclosing.distance && flow.kind === "logic")) {
          enclosing = { flow, step, distance };
        }
      } else if (span.line === site.line) {
        const distance = Math.abs(span.start - site.start);
        if (!sameLine || distance < sameLine.distance) sameLine = { flow, step, distance };
      }
    }
  }
  return enclosing ?? sameLine;
}

// A path is a single possible experience, in order. Only explicit operations
// and checks belong here, never the implementation labels from a Flow.
export type NumericRule =
  | { op: "lt" | "le" | "eq" | "ne" | "ge" | "gt"; value: number }
  | { op: "whole" | "present" }
  | { op: "and" | "or"; rules: NumericRule[] }
  | { op: "not"; rule: NumericRule };
export type ExperienceStep =
  | { kind: "check"; question: string; answer: boolean; explanation: string; rule?: NumericRule }
  | { kind: "operation"; text: string };
export type ExperiencePath = {
  steps: ExperienceStep[];
  result: string;
  status: "success" | "stopped" | "neutral" | "unknown";
  // IDs of actions the user can choose from here, not automatic transitions.
  next?: string[];
};
export type Experience = {
  id: string;
  title: string;
  action: string;
  paths: ExperiencePath[];
  input?: { label: string };
  partial?: boolean;
  // Optional implementation view. Public walkthrough text stays free of code.
  trace?: Flow;
};
function mapNext(paths: ExperiencePath[], resolve: (id: string) => string | undefined): ExperiencePath[] {
  return paths.map(path => {
    if (!path.next) return path;
    const { next, ...rest } = path;
    const ids = [...new Set(next.map(resolve).filter(id => id !== undefined))];
    return ids.length ? { ...rest, next: ids } : rest;
  });
}

export function scopeExperiences(items: Experience[], section: string): Experience[] {
  const scope = (id: string) => `${section}:${id}`;
  return items.map(item => ({ ...item, id: scope(item.id), paths: mapNext(item.paths, scope) }));
}

export function uniqueExperiences(items: Experience[], limit = items.length) {
  // First group by visible behavior. Split groups by their destinations until
  // stable, so matching cycles across scans don't depend on scan-local IDs.
  const unique = new Map<string, Experience>();
  let aliases = new Map<string, string>();
  let previousSize: number;
  do {
    previousSize = unique.size;
    unique.clear();
    const ids = new Map<string, string>();
    for (const item of items) {
      const paths = mapNext(item.paths, id => aliases.get(id));
      const key = JSON.stringify([item.title, item.action, paths, item.input, item.partial, item.trace?.id]);
      const first = unique.get(key) ?? item;
      unique.set(key, first);
      ids.set(item.id, first.id);
    }
    aliases = ids;
  } while (unique.size > previousSize && unique.size < items.length);

  const kept = [...unique.values()].slice(0, Math.max(0, limit));
  const retained = new Set(kept.map(item => item.id));
  for (const [id, target] of aliases) if (!retained.has(target)) aliases.delete(id);
  return kept.map(item => ({ ...item, paths: mapNext(item.paths, id => aliases.get(id)) }));
}
export type Analysis = { flows: Flow[]; fields: Field[]; diagnostics: string[]; experiences?: Experience[]; semantic?: SemanticIndex };
export type Parsed = {
  steps: Step[]; links: Connection[]; entries: Step[]; logic: Flow[]; fields: Field[]; diagnostics: string[];
};
export function emptyParsed(): Parsed {
  return { steps: [], links: [], entries: [], logic: [], fields: [], diagnostics: [] };
}
export type Section = { id: string; name: string; count: number };
export type ChangeRange = [start: number, end: number, status: NonNullable<Step["change"]>];
export type SourceChanges = {
  base: string; files: [string, ChangeRange[]][]; sections: string[];
  addedFiles?: string[];
  fileSections?: [file: string, section: string][];
  methods?: [string, [start: number, end: number][]][];
  manifests?: string[];
};
export type Snapshot = Analysis & {
  project: string; projectId: string; revision: string; fileCount: number;
  explanationProvider?: "ollama" | "openai";
  sourceChanges?: SourceChanges;
  sections?: Section[]; section?: string; watch?: boolean; watchVersion?: string;
};
export type Edit = { id: string; value: string };
export type Files = Map<string, string>;

export type GraphLocation = { section: string; flowId: string; stepId?: string };
export type ReferenceSite = {
  file: string; line: number; context?: string; location?: GraphLocation;
  role: "declaration" | "definition" | "implementation" | "call" | "inferred call" | SymbolUse["mode"];
};
export type NodeReferences = {
  groups: { section: string; symbolId: string; name: string; kind: SymbolKind; sites: ReferenceSite[] }[];
  unresolved: string[];
  sectionOnly: boolean;
};
export type Hit = GraphLocation & {
  name: string; kind: Flow["kind"]; stepId: string; label: string; source: Source;
  relation?: string; inferred: boolean; targetSection?: string;
};
// `flow` is an indexed flowchart that answers on its own; otherwise `story` is a custom one.
export type Answer = { answer: string; hits: Hit[]; uncertain: boolean; fallback?: boolean;
  flow?: GraphLocation; story?: WorkflowStory };
export type WorkflowStory = {
  diagram: Flow;
  summary: string;
  partial: boolean;
  references: Record<string, { detail: string; origins: Hit[] }>;
};

export function locationKey({ section, flowId, stepId }: GraphLocation) {
  return JSON.stringify([section, flowId, stepId]);
}

// A reference to the screen takes precedence over a conversational pronoun.
export function questionScope(prompt: string) {
  if (/\b(?:here|on (?:the|my) canvas|(?:this|these|those)(?!\s+(?:project|repo|repository|codebase|app)\b))\b/i.test(prompt)
    || /\b(?:current(?:ly open)?|active|selected|visible|open|highlighted|my)\s+(?:flow(?:chart)?|workflow|canvas|diagram|node|step|method|function|class|component|action|path|selection|code|view|file|symbol|trace|branch|edge|check|call|line)s?\b/i.test(prompt)
    || /^(?:please\s+)?(?:explain|describe|summarize|walk me through)\s+(?:the\s+)?(?:flow(?:chart)?|workflow|diagram|selection|canvas)[?.! ]*$/i.test(prompt)) return "active";
  if (/\b(?:it|they|them|previous answer|you mentioned)\b/i.test(prompt)
    || /^(?:please )?(?:what are |what is |show |explain |describe |list |show me )?(?:its|their)\b/i.test(prompt)
    || /^(?:what happens next|why|continue|tell me more|explain that)[?!. ]*$/i.test(prompt)) return "followUp";
  return "search";
}
