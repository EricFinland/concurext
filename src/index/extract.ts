import type { Node, Tree } from "web-tree-sitter";
import type { FileIndex, Lang, SymbolInfo } from "../types.js";
import { languageFor, parserFor } from "./languages.js";

/** Files larger than this are tracked at whole-file granularity only. */
const MAX_PARSE_BYTES = 1_000_000;

export function fileSymbolId(file: string): string {
  return `${file}#file`;
}

export function symbolId(file: string, kind: string, name: string): string {
  return `${file}#${kind}:${name}`;
}

/** The short name a caller would write, for example `findById` for `UserRepo.findById`. */
export function referenceName(symbol: string): string | null {
  const hash = symbol.lastIndexOf("#");
  const rest = symbol.slice(hash + 1);
  if (rest === "file") return null;
  const name = rest.slice(rest.indexOf(":") + 1);
  return name.slice(name.lastIndexOf(".") + 1);
}

export function fileOfSymbol(symbol: string): string {
  return symbol.slice(0, symbol.lastIndexOf("#"));
}

/**
 * Collapse formatting so that reflowing a signature does not look like a contract change.
 * Applied identically to both sides of a diff, so it only has to be consistent.
 */
export function normalizeContract(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/([([<]) /g, "$1")
    .replace(/ ([)\]>,;])/g, "$1")
    .replace(/,([)\]}])/g, "$1")
    .replace(/[;,] ?}/g, " }")
    .trim()
    .replace(/[;:{]$/, "")
    .trim();
}

function wholeFileIndex(file: string, lang: Lang | null, hasErrors = false): FileIndex {
  return {
    file,
    lang,
    hasErrors,
    symbols: [
      {
        id: fileSymbolId(file),
        kind: "file",
        name: file,
        file,
        startLine: 1,
        endLine: Number.MAX_SAFE_INTEGER,
        exported: false,
        contract: null,
      },
    ],
    imports: [],
    identifiers: new Map(),
    importedNames: new Set(),
  };
}

/** Parse one file into symbols, contracts, imports and an identifier table. */
export async function indexSource(file: string, source: string): Promise<FileIndex> {
  const lang = languageFor(file);
  if (!lang || source.length > MAX_PARSE_BYTES) return wholeFileIndex(file, lang);

  let tree: Tree | null = null;
  try {
    const parser = await parserFor(lang);
    tree = parser.parse(source);
    if (!tree) return wholeFileIndex(file, lang, true);
    const ctx = new Extraction(file, source);
    if (lang === "python") extractPython(tree.rootNode, ctx);
    else extractTypeScript(tree.rootNode, ctx);
    scanIdentifiers(tree, lang, ctx);
    const symbols = ctx.finish();
    return {
      file,
      lang,
      hasErrors: tree.rootNode.hasError,
      symbols: symbols.length > 0 ? symbols : wholeFileIndex(file, lang).symbols,
      imports: ctx.imports,
      identifiers: ctx.identifiers,
      importedNames: ctx.importedNames,
    };
  } catch {
    return wholeFileIndex(file, lang, true);
  } finally {
    tree?.delete();
  }
}

class Extraction {
  readonly imports: string[] = [];
  readonly identifiers = new Map<string, number>();
  readonly importedNames = new Set<string>();
  private readonly symbols = new Map<string, SymbolInfo>();
  /** Names exported through a separate `export { a, b }` clause. */
  readonly lateExports = new Set<string>();

  constructor(
    readonly file: string,
    readonly source: string,
  ) {}

  /** Source text of [start, end) with comments removed. */
  text(node: Node, start = node.startIndex, end = node.endIndex): string {
    let out = "";
    let pos = start;
    for (const comment of node.descendantsOfType("comment")) {
      if (comment.startIndex < pos || comment.endIndex > end) continue;
      out += this.source.slice(pos, comment.startIndex);
      pos = comment.endIndex;
    }
    return out + this.source.slice(pos, end);
  }

  /** Text from the start of `node` up to the start of its body. */
  header(node: Node, body: Node | null): string {
    return this.text(node, node.startIndex, body ? body.startIndex : node.endIndex);
  }

  add(
    kind: string,
    name: string,
    range: Node,
    exported: boolean,
    contract: string,
    topLevelName = name,
  ): void {
    const id = symbolId(this.file, kind, name);
    const normalized = normalizeContract(contract);
    const existing = this.symbols.get(id);
    if (existing) {
      // Overloads and redeclarations share one id. Keep every signature.
      existing.endLine = Math.max(existing.endLine, range.endPosition.row + 1);
      existing.startLine = Math.min(existing.startLine, range.startPosition.row + 1);
      existing.contract = `${existing.contract}; ${normalized}`;
      existing.exported ||= exported;
      return;
    }
    this.symbols.set(id, {
      id,
      kind,
      name,
      file: this.file,
      startLine: range.startPosition.row + 1,
      endLine: range.endPosition.row + 1,
      exported,
      contract: normalized,
    });
    this.topLevel.set(id, topLevelName);
  }

  private readonly topLevel = new Map<string, string>();

  finish(): SymbolInfo[] {
    const out: SymbolInfo[] = [];
    for (const symbol of this.symbols.values()) {
      const exported = symbol.exported || this.lateExports.has(this.topLevel.get(symbol.id) ?? "");
      out.push({ ...symbol, exported, contract: exported ? symbol.contract : null });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// TypeScript and JavaScript
// ---------------------------------------------------------------------------

function extractTypeScript(root: Node, ctx: Extraction): void {
  for (const node of root.namedChildren) {
    switch (node.type) {
      case "import_statement":
        addTsImport(node, ctx);
        break;
      case "export_statement": {
        const source = node.childForFieldName("source");
        if (source) {
          ctx.imports.push(stripQuotes(source.text));
          break;
        }
        const declaration = node.childForFieldName("declaration");
        if (declaration) {
          const isDefault = node.children.some((c) => c.type === "default");
          tsDeclaration(declaration, node, true, isDefault, ctx);
          break;
        }
        for (const clause of node.namedChildren) {
          if (clause.type !== "export_clause") continue;
          for (const spec of clause.namedChildren) {
            const local = spec.childForFieldName("name");
            if (local) ctx.lateExports.add(local.text);
          }
        }
        break;
      }
      default:
        tsDeclaration(node, node, false, false, ctx);
    }
  }
}

function addTsImport(node: Node, ctx: Extraction): void {
  const source = node.childForFieldName("source");
  if (source) ctx.imports.push(stripQuotes(source.text));
}

function stripQuotes(text: string): string {
  return text.replace(/^['"`]|['"`]$/g, "");
}

function tsDeclaration(
  node: Node,
  range: Node,
  exported: boolean,
  isDefault: boolean,
  ctx: Extraction,
): void {
  const nameNode = node.childForFieldName("name");
  const name = nameNode?.text ?? (isDefault ? "default" : null);

  switch (node.type) {
    case "function_declaration":
    case "generator_function_declaration":
    case "function_signature":
      if (name) {
        ctx.add(
          "function",
          name,
          range,
          exported,
          ctx.header(node, node.childForFieldName("body")),
        );
      }
      return;
    case "class_declaration":
    case "abstract_class_declaration":
      if (name) tsClass(node, range, name, exported, ctx);
      return;
    case "interface_declaration":
      if (name) ctx.add("interface", name, range, exported, ctx.text(node));
      return;
    case "type_alias_declaration":
      if (name) ctx.add("type", name, range, exported, ctx.text(node));
      return;
    case "enum_declaration":
      if (name) ctx.add("enum", name, range, exported, ctx.text(node));
      return;
    case "lexical_declaration":
    case "variable_declaration":
      for (const declarator of node.namedChildren) {
        if (declarator.type === "variable_declarator") tsVariable(declarator, range, exported, ctx);
      }
      return;
    default:
      return;
  }
}

function tsVariable(declarator: Node, range: Node, exported: boolean, ctx: Extraction): void {
  const nameNode = declarator.childForFieldName("name");
  if (nameNode?.type !== "identifier") return;
  const name = nameNode.text;
  const value = declarator.childForFieldName("value");
  const type = declarator.childForFieldName("type");

  if (value && (value.type === "arrow_function" || value.type === "function_expression")) {
    const body = value.childForFieldName("body");
    const header = ctx
      .text(declarator, declarator.startIndex, body ? body.startIndex : declarator.endIndex)
      .replace(/=>\s*$/, "");
    ctx.add("function", name, range, exported, header);
    return;
  }
  const surface = type ? ctx.text(declarator, declarator.startIndex, type.endIndex) : name;
  ctx.add("const", name, range, exported, surface);
}

function isHiddenMember(member: Node): boolean {
  const nameNode = member.childForFieldName("name");
  if (nameNode?.type === "private_property_identifier") return true;
  return member.children.some(
    (c) => c.type === "accessibility_modifier" && (c.text === "private" || c.text === "protected"),
  );
}

function tsClass(node: Node, range: Node, name: string, exported: boolean, ctx: Extraction): void {
  const body = node.childForFieldName("body");
  const fields: string[] = [];

  for (const member of body?.namedChildren ?? []) {
    if (isHiddenMember(member)) continue;
    const memberName = member.childForFieldName("name")?.text;
    if (!memberName) continue;
    switch (member.type) {
      case "method_definition":
      case "method_signature":
      case "abstract_method_signature":
        ctx.add(
          "class",
          `${name}.${memberName}`,
          member,
          exported,
          ctx.header(member, member.childForFieldName("body")),
          name,
        );
        break;
      case "public_field_definition": {
        const value = member.childForFieldName("value");
        const end = value ? value.startIndex : member.endIndex;
        fields.push(
          normalizeContract(ctx.text(member, member.startIndex, end).replace(/=\s*$/, "")),
        );
        break;
      }
      default:
        break;
    }
  }

  const header = normalizeContract(ctx.header(node, body));
  const surface = fields.length > 0 ? `${header} { ${fields.join("; ")} }` : header;
  ctx.add("class", name, range, exported, surface);
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

function extractPython(root: Node, ctx: Extraction): void {
  const all = pythonAll(root);
  const isPublic = (name: string) => (all ? all.has(name) : !name.startsWith("_"));

  for (const node of root.namedChildren) {
    switch (node.type) {
      case "import_statement":
        for (const child of node.namedChildren) {
          const module = child.type === "aliased_import" ? child.childForFieldName("name") : child;
          if (module) ctx.imports.push(module.text);
        }
        break;
      case "import_from_statement": {
        const module = node.childForFieldName("module_name");
        if (module) ctx.imports.push(module.text);
        break;
      }
      default:
        pyDefinition(node, isPublic, ctx);
    }
  }
}

function pythonAll(root: Node): Set<string> | null {
  for (const node of root.namedChildren) {
    if (node.type !== "expression_statement") continue;
    const assignment = node.namedChildren[0];
    if (assignment?.type !== "assignment") continue;
    if (assignment.childForFieldName("left")?.text !== "__all__") continue;
    const right = assignment.childForFieldName("right");
    if (!right) return null;
    const names = right
      .descendantsOfType("string")
      .map((s) => s.text.replace(/^['"]+|['"]+$/g, ""));
    return new Set(names);
  }
  return null;
}

function unwrapDecorated(node: Node): Node {
  if (node.type !== "decorated_definition") return node;
  return node.childForFieldName("definition") ?? node;
}

function pyDefinition(outer: Node, isPublic: (name: string) => boolean, ctx: Extraction): void {
  const node = unwrapDecorated(outer);
  const name = node.childForFieldName("name")?.text;
  if (!name) return;
  const body = node.childForFieldName("body");

  if (node.type === "function_definition") {
    ctx.add("function", name, outer, isPublic(name), ctx.header(node, body));
    return;
  }
  if (node.type !== "class_definition") return;

  const exported = isPublic(name);
  const fields: string[] = [];
  for (const memberOuter of body?.namedChildren ?? []) {
    const member = unwrapDecorated(memberOuter);
    if (member.type === "function_definition") {
      const memberName = member.childForFieldName("name")?.text;
      if (!memberName) continue;
      const dunder = memberName.startsWith("__") && memberName.endsWith("__");
      if (memberName.startsWith("_") && !dunder) continue;
      ctx.add(
        "class",
        `${name}.${memberName}`,
        memberOuter,
        exported,
        ctx.header(member, member.childForFieldName("body")),
        name,
      );
      continue;
    }
    if (member.type === "expression_statement") {
      const assignment = member.namedChildren[0];
      const type = assignment?.childForFieldName("type");
      const left = assignment?.childForFieldName("left");
      if (assignment?.type === "assignment" && type && left && !left.text.startsWith("_")) {
        fields.push(normalizeContract(`${left.text}: ${type.text}`));
      }
    }
  }
  const header = normalizeContract(ctx.header(node, body));
  const surface = fields.length > 0 ? `${header} { ${fields.join("; ")} }` : header;
  ctx.add("class", name, outer, exported, surface);
}

// ---------------------------------------------------------------------------
// Identifier scan (used for "does this file reference symbol X")
// ---------------------------------------------------------------------------

const IDENTIFIER_TYPES = new Set([
  "identifier",
  "type_identifier",
  "property_identifier",
  "shorthand_property_identifier",
]);

const IMPORT_TYPES = new Set(["import_statement", "import_from_statement"]);

function scanIdentifiers(tree: Tree, _lang: Lang, ctx: Extraction): void {
  const cursor = tree.walk();
  let importDepth = -1;
  let depth = 0;
  try {
    for (;;) {
      const type = cursor.nodeType;
      if (importDepth < 0 && IMPORT_TYPES.has(type)) importDepth = depth;
      if (IDENTIFIER_TYPES.has(type)) {
        const name = cursor.nodeText;
        if (importDepth >= 0) ctx.importedNames.add(name);
        else if (!ctx.identifiers.has(name)) {
          ctx.identifiers.set(name, cursor.startPosition.row + 1);
        }
      }
      if (cursor.gotoFirstChild()) {
        depth++;
        continue;
      }
      for (;;) {
        if (importDepth === depth) importDepth = -1;
        if (cursor.gotoNextSibling()) break;
        if (!cursor.gotoParent()) return;
        depth--;
      }
    }
  } finally {
    cursor.delete();
  }
}

// ---------------------------------------------------------------------------
// Region lookup
// ---------------------------------------------------------------------------

/**
 * Symbols overlapping a 1-based inclusive line range. When the range sits entirely inside a
 * nested symbol (a method), the enclosing symbol (its class) is left out.
 */
export function symbolsInRange(index: FileIndex, startLine: number, endLine: number): SymbolInfo[] {
  const hits = index.symbols.filter((s) => s.startLine <= endLine && s.endLine >= startLine);
  return hits.filter((outer) => {
    return !hits.some(
      (inner) =>
        inner !== outer &&
        inner.startLine >= outer.startLine &&
        inner.endLine <= outer.endLine &&
        (inner.startLine > outer.startLine || inner.endLine < outer.endLine) &&
        inner.startLine <= startLine &&
        inner.endLine >= endLine,
    );
  });
}

/** 1-based inclusive line ranges of every occurrence of `needle` in `source`. */
export function findLineRanges(source: string, needle: string, all: boolean): [number, number][] {
  if (!needle) return [];
  const ranges: [number, number][] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(needle, from);
    if (at < 0) break;
    const startLine = lineAt(source, at);
    const endLine = startLine + countNewlines(needle.replace(/\r?\n$/, ""));
    ranges.push([startLine, endLine]);
    if (!all) break;
    from = at + needle.length;
  }
  return ranges;
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf("\n"); i >= 0 && i < offset; i = source.indexOf("\n", i + 1)) line++;
  return line;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) count++;
  return count;
}
