import type { Files, Source } from "../shared.js";
import { cppFile } from "./extensions.js";

export type NativeCommand = {
  id: string;
  title: string;
  definition: string;
  menuId?: string;
  handler: string;
  source: Source;
  factory: Source;
  command?: { name: string; source: Source; declaration?: Source };
  param?: string;
  registration?: Source;
};

type Label = Pick<NativeCommand, "title" | "source">;
type Creation = Pick<NativeCommand, "handler" | "factory" | "param">;
type Value = { name: string; source: Source; literal: boolean };
type Sites<T> = Map<string, T | null>;
const tests = /(?:^|[/\\._-])(?:unit|integration|auto)?tests?(?:[/\\._-]|$)/i;
const maxCommands = 1024;
const maxBody = 16 * 1024;

// Preserve UTF-16 offsets, including inside comments and literals. Only read a
// literal from the original text after matching its position in a known API.
function mask(text: string) {
  const tokens = /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)|R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|(?<!\d)'(?:\\[\s\S]|[^'\\\r\n])*'?/g;
  const code = text.replace(tokens, token => {
    if (token.startsWith("/")) return " ".repeat(token.length);
    if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) return `"${"~".repeat(token.length - 2)}"`;
    return "@".repeat(token.length);
  });
  // Suppress explicitly disabled examples without guessing build flags.
  if (!/^[ \t]*#[ \t]*if[ \t]+0\b/m.test(code)) return code;
  let depth = 0;
  return code.replace(/^.+$/gm, line => {
    const branch = /^[ \t]*#[ \t]*(if|ifdef|ifndef|else|elif|endif)\b/.exec(line)?.[1];
    if (branch === "endif" && depth) depth--;
    else if ((branch === "else" || branch === "elif") && depth === 1) depth = 0;
    else if (branch?.startsWith("if") && (depth || /^[ \t]*#[ \t]*if[ \t]+0\s*$/.test(line))) depth++;
    return depth ? " ".repeat(line.length) : line;
  });
}

function unit(file: string, text: string) {
  const lines = [0];
  let scanned = 0;
  function source(start: number, length: number): Source {
    while (scanned < start) if (text[scanned++] === "\n") lines.push(scanned);
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid] <= start) lo = mid + 1;
      else hi = mid;
    }
    return { file, start, end: start + length, line: lo };
  }
  function literal(start: number, length: number): string | undefined {
    try {
      return JSON.parse(text.slice(start, start + length));
    } catch {
      return undefined; // Unsupported C++ escape.
    }
  }
  return { code: mask(text), source, literal };
}
type Unit = ReturnType<typeof unit>;

// Never pick an arbitrary implementation for a duplicate unqualified name.
function record<T>(map: Sites<T>, key: string, value: T | null) {
  map.set(key, map.has(key) && map.get(key) !== value ? null : value);
}

function localized(u: Unit, start: number): Label | null {
  const call = /^_LCLZ\s*\(\s*(?:u8|[LuU])?"~*"\s*,\s*(?:u8|[LuU])?("~{1,256}")\s*\)(?=\s*[,)};])/d.exec(u.code.slice(start, start + 1024));
  if (!call) return null;
  const title = u.literal(start + call.indices![1][0], call[1].length)?.trim();
  return title ? { title, source: u.source(start, call[0].length) } : null;
}

type Info = Label & { key?: Value };

function label(u: Unit, offset: number, body: string, names: Sites<Label>): Info | null {
  // Only the second Info argument is the name. Tooltips also contain _LCLZ.
  const info = /(?<!:)\b(?:Nu::)?Info(?:\s+\w+)?\s*[({]\s*([^,;{}]{1,256}),\s*/d.exec(body);
  if (!info) return null;
  const start = info.index + info[0].length;
  const symbol = /^(\w+)\s*[,)}]/.exec(body.slice(start));
  const title = symbol ? names.get(symbol[1]) : localized(u, offset + start);
  if (!title) return null;
  // Menu XML uses the first Info argument, not the localization or AutoCAD key.
  const id = /^((?:Ns::)?ToIString\s*\(\s*)?(L?"~{1,96}"|[A-Za-z_]\w*)\s*(?:\))?\s*$/d.exec(info[1]);
  const key = id && value(u, offset + info.indices![1][0], id);
  return key ? { ...title, key } : title;
}

function creation(u: Unit, offset: number, body: string): Creation | null {
  // Match what the method actually returns, not a helper allocated earlier.
  const allocation = /\b(?:return\s+|(\w+)\s*=\s*)(new\s+(?:\w+::)*(\w+)\s*\([^;{}]*\))\s*;/dg;
  const returned = new Set([...body.matchAll(/\breturn\s+(\w+)\s*;/g)].map(m => m[1]));
  let result: Creation | null = null;
  for (const m of body.matchAll(allocation)) {
    const [, variable, expression, handler] = m;
    if (variable && !returned.has(variable)) continue;
    if (result || /\bnew\b/.test(expression.slice(3))) return null; // No single target.
    result = { handler, factory: u.source(offset + m.indices![2][0], expression.length) };
    if (!variable) continue;
    for (const param of body.matchAll(/\b(\w+)\s*->\s*acadCmdParam\s*\(\s*L?("~{1,128}")\s*\)/dg)) {
      if (param[1] !== variable || param.index < m.index) continue;
      const value = u.literal(offset + param.indices![2][0], param[2].length);
      if (value) result.param = value;
      break;
    }
  }
  return result;
}

function value(u: Unit, offset: number, match: RegExpExecArray): Value | null {
  const source = u.source(offset + match.index, match[0].length);
  const argument = match[2];
  if (!argument.endsWith('"')) return { name: argument, source, literal: false };
  const prefix = argument.startsWith("L") ? 1 : 0;
  const name = u.literal(offset + match.indices![2][0] + prefix, argument.length - prefix);
  return name && /^[\w.-]{1,96}$/.test(name) ? { name, source, literal: true } : null;
}

function commandName(u: Unit, offset: number, body: string) {
  const setter = /(?<![.>])\b(?:this\s*->\s*)?(acadCmdName)\s*\(\s*(?:(?:Ns::)?ToHString\s*\(\s*)?(L?"~{1,96}"|[A-Za-z_]\w*)(?:\s*\))?\s*(?:,[^;{}]*)?\)\s*;/dg;
  const match = setter.exec(body);
  if (match) return setter.test(body) ? null : value(u, offset, match);
}

function* methods(code: string) {
  const signature = /\b(\w+(?:CmdDef|CommandDef(?:inition)?)(?:Base)?)\s*::\s*(info|onCreateCommand|\1)\s*\([^;{}()]{0,512}\)\s*(?:const\s*)?(?::([^;{}]{1,1024}))?\{/g;
  for (const method of code.matchAll(signature)) {
    const start = method.index + method[0].length;
    const limit = Math.min(code.length, start + maxBody);
    let depth = 1, end = start;
    for (; end < limit && depth; end++) {
      if (code[end] === "{") depth++;
      if (code[end] === "}") depth--;
    }
    if (!depth) yield { method, start, body: code.slice(start, end - 1) };
  }
}

function inherited<T>(key: string, sites: Sites<T>, bases: Sites<string>): T | undefined {
  for (let i = 0; key && i < 12; i++) {
    // An unrecognized override blocks fallback to an inherited implementation.
    if (sites.has(key)) return sites.get(key) ?? undefined;
    key = bases.get(key) ?? "";
  }
}

function constants(files: Files, names: string[], setters: Sites<Value>, labels: Sites<Info>) {
  const values: Sites<Value> = new Map();
  if (![...setters.values()].some(v => v && !v.literal) &&
      ![...labels.values()].some(v => v?.key && !v.key.literal)) return values;
  for (const file of names) {
    const text = files.get(file)!;
    if (!/#\s*define|constexpr|\bconst\s+(?:w?char|auto)\b/.test(text)) continue;
    const u = unit(file, text);
    const definition = /(?:^[ \t]*#[ \t]*define[ \t]+|\b(?:constexpr|const)\s+(?:w?char|auto)\b[\s*]+)(\w+)(?:[ \t]*\[\])?(?:[ \t]*=[ \t]*|[ \t]+)(L?"~{1,96}"|[A-Za-z_]\w*)[ \t]*(?:;|$)/dgm;
    for (const match of u.code.matchAll(definition)) {
      record(values, match[1], value(u, 0, match));
    }
  }
  return values;
}

function literalTarget(setter: Value, values: Sites<Value>) {
  let target = setter;
  for (let i = 0; !target.literal && i < 12; i++) {
    const next = values.get(target.name);
    if (!next) break;
    target = next;
  }
  return target.literal ? target : undefined;
}

function resolve(setter: Value, values: Sites<Value>): NativeCommand["command"] {
  const { name, source } = setter;
  const target = literalTarget(setter, values);
  return target && target !== setter ? { name: target.name, source, declaration: target.source } : { name, source };
}

export function commandSource(file: string) {
  return cppFile.test(file) && !tests.test(file) && !/Tests?\.[\w+]+$/.test(file);
}

export function nativeCommands(files: Files, diagnostics: string[]): NativeCommand[] {
  const names = [...files.keys()].filter(commandSource).sort();
  const labels: Sites<Info> = new Map(), factories: Sites<Creation> = new Map();
  const bases: Sites<string> = new Map(), setters: Sites<Value> = new Map(), registrations: Sites<Source> = new Map();
  for (const file of names) {
    const text = files.get(file)!;
    if (!/CmdDef|CommandDef/.test(text)) continue;
    const u = unit(file, text);
    // A multiline macro body isn't itself a command definition.
    u.code = u.code.replace(/^[ \t]*#(?:[^\r\n\\]|\\(?:\r?\n|[^\r\n]))*/gm, line => " ".repeat(line.length));
    const derived = /\b(?:class|struct)\s+(?:\w+\s+)?(\w+(?:CmdDef|CommandDef(?:inition)?)(?:Base)?)\s*(?:final\s*)?:\s*(?:public\s+)?(?:\w+::)*(\w+)\s*[{,]/g;
    for (const m of u.code.matchAll(derived)) record(bases, m[1], m[2]);
    const members = /\b(?:\w+::){0,8}(\w+(?:CmdDef|CommandDef(?:inition)?))\s+m_\w+\s*;/g;
    for (const m of u.code.matchAll(members)) record(registrations, m[1], u.source(m.index, m[0].length));
    const titles: Sites<Label> = new Map();
    for (const m of u.code.matchAll(/\bconst\s+(?:Ns::)?(?:IString|auto)\s+(\w+)\s*=\s*(?=_LCLZ)/g)) {
      record(titles, m[1], localized(u, m.index + m[0].length));
    }
    for (const { method, start, body } of methods(u.code)) {
      const [, key, name, initializer] = method;
      if (name === "info") record(labels, key, label(u, start, body, titles));
      else if (name === "onCreateCommand") record(factories, key, creation(u, start, body));
      else {
        const setter = commandName(u, start, body);
        if (setter !== undefined) record(setters, key, setter);
        const base = /^\s*(?:\w+::)*(\w+)\s*\(\s*(?:\w+::)*info\s*\(/.exec(initializer ?? "");
        if (base) record(bases, key, base[1]);
      }
    }
  }
  const values = constants(files, names, setters, labels);
  const result: NativeCommand[] = [];
  for (const [definition, info] of labels) {
    if (!info) continue;
    const factory = inherited(definition, factories, bases);
    if (!factory) continue;
    if (result.length === maxCommands) {
      diagnostics.push(`Native commands limited to ${maxCommands} actions.`);
      break;
    }
    const setter = inherited(definition, setters, bases);
    const registration = registrations.get(definition);
    const { key, ...title } = info;
    const menuId = key && literalTarget(key, values)?.name;
    result.push({
      id: `native:${definition}`, definition, ...title, ...factory,
      ...(menuId && { menuId }),
      ...(setter && { command: resolve(setter, values) }),
      ...(registration && { registration }),
    });
  }
  return result;
}
