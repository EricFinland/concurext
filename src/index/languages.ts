import { createRequire } from "node:module";
import path from "node:path";
import { Language, Parser } from "web-tree-sitter";
import type { Lang } from "../types.js";

const require = createRequire(import.meta.url);

const GRAMMARS: Record<Lang, string> = {
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
};

const EXTENSIONS: Record<string, Lang> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  // The tsx grammar also covers plain JavaScript and JSX.
  ".tsx": "tsx",
  ".js": "tsx",
  ".jsx": "tsx",
  ".mjs": "tsx",
  ".cjs": "tsx",
  ".py": "python",
};

export function languageFor(file: string): Lang | null {
  return EXTENSIONS[path.extname(file).toLowerCase()] ?? null;
}

let initialized: Promise<void> | null = null;
const parsers = new Map<Lang, Promise<Parser>>();

/** Parsers are created once per language and reused. Parsing itself is synchronous. */
export function parserFor(lang: Lang): Promise<Parser> {
  let parser = parsers.get(lang);
  if (!parser) {
    parser = (async () => {
      initialized ??= Parser.init();
      await initialized;
      const language = await Language.load(require.resolve(GRAMMARS[lang]));
      const p = new Parser();
      p.setLanguage(language);
      return p;
    })();
    parsers.set(lang, parser);
  }
  return parser;
}
